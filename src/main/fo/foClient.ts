import { net } from 'electron'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type {
  FoAskResult,
  FoAuthStatus,
  FoConversationResult,
  FoConversationsResult,
  FoConversationView,
  FoMessageView,
  FoTurnStatus
} from '@shared/fo'
import { deleteVaultSecret, getVaultSecret, listVaultKeys, setVaultSecret } from '../securityVault'
import { loadAccountProxyUrl } from '../muse/accountProxy'
import { proxyFetch } from '../proxyTransport'

/**
 * Fo by Wajo client.
 *
 * Fo exposes an official MCP server (streamable HTTP) at
 * https://mcp.api.wajo.ai/fo. Authentication is a per-user Wajo API key
 * (`wak_…`, OG Fo plan or higher) sent as the `X-API-Key` header. The key is
 * stored per BotArk account in the encrypted vault and never leaves Main.
 *
 * Tools used: ask_fo, get_fo_reply, list_fo_conversations,
 * get_fo_conversation. ask_fo waits server-side up to ~45s; a turn that is
 * still `working` must be followed with get_fo_reply, never re-asked.
 */

export const FO_MCP_URL = 'https://mcp.api.wajo.ai/fo'
const VAULT_PREFIX = 'internal.fo.'
const ASK_TIMEOUT_MS = 75_000
const REPLY_TIMEOUT_MS = 60_000
const READ_TIMEOUT_MS = 30_000

interface StoredFoAccount {
  accountId: string
  apiKey: string
  displayName: string
  conversationId?: string
  updatedAt: number
}

function vaultKey(accountId: string): string {
  if (typeof accountId !== 'string' || !/^[\w-]{1,100}$/.test(accountId)) {
    throw new Error('Invalid Fo account ID')
  }
  return VAULT_PREFIX + accountId
}

async function readAccount(accountId: string): Promise<StoredFoAccount | null> {
  const value = await getVaultSecret(vaultKey(accountId))
  if (!value) return null
  try {
    return JSON.parse(value) as StoredFoAccount
  } catch {
    return null
  }
}

async function writeAccount(account: StoredFoAccount): Promise<void> {
  await setVaultSecret(vaultKey(account.accountId), JSON.stringify(account))
}

/** A Wajo API key is `wak_…`; reject anything else before it reaches the wire. */
export function validateFoApiKey(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const key = value.trim()
  if (!/^wak_[!-~]+$/.test(key)) return null
  return key
}

type ToolCaller = (
  accountId: string,
  apiKey: string,
  tool: string,
  args: Record<string, unknown>,
  timeoutMs: number
) => Promise<unknown>

let toolCallerOverride: ToolCaller | null = null

/** Test seam: replace the MCP transport with a mock. Pass null to restore. */
export function __setFoToolCallerForTests(caller: ToolCaller | null): void {
  toolCallerOverride = caller
}


function requireToolSuccess(result: unknown): unknown {
  if (asRecord(result).isError === true) {
    // Avoid leaking provider response text into the UI or logs on failure.
    throw new Error('Fo reported an MCP tool error')
  }
  return result
}

async function callFoTool(
  accountId: string,
  apiKey: string,
  tool: string,
  args: Record<string, unknown>,
  timeoutMs: number
): Promise<unknown> {
  if (toolCallerOverride) return requireToolSuccess(await toolCallerOverride(accountId, apiKey, tool, args, timeoutMs))
  // Fail closed on unreadable proxy config, same as the Today client.
  const proxyUrl = await loadAccountProxyUrl(accountId)
  const customFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (proxyUrl) return proxyFetch(proxyUrl, target, init)
    return net.fetch(target, init)
  }) as typeof fetch
  const transport = new StreamableHTTPClientTransport(new URL(FO_MCP_URL), {
    requestInit: { headers: { 'X-API-Key': apiKey } },
    fetch: customFetch
  })
  const client = new Client({ name: 'BotArk', version: '1' })
  try {
    await client.connect(transport, { timeout: READ_TIMEOUT_MS })
    return requireToolSuccess(await client.callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutMs }))
  } finally {
    try {
      await client.close()
    } catch {
      /* closing must not mask the tool result */
    }
  }
}

/** MCP tool results arrive as structuredContent and/or text content (JSON or plain). */
export function extractToolPayload(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result
  const record = result as Record<string, unknown>
  if (record.structuredContent && typeof record.structuredContent === 'object') {
    return record.structuredContent
  }
  const content = Array.isArray(record.content) ? record.content : []
  const texts = content
    .filter((part): part is { type: string; text: string } =>
      Boolean(part) && typeof part === 'object' && (part as { type?: unknown }).type === 'text' &&
      typeof (part as { text?: unknown }).text === 'string')
    .map((part) => part.text)
  if (texts.length === 0) return record
  const joined = texts.join('\n').trim()
  try {
    return JSON.parse(joined) as unknown
  } catch {
    return { response: joined }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function pickString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return undefined
}

export function parseFoTurn(payload: unknown): { status: FoTurnStatus; conversationId?: string; reply?: string } {
  const record = asRecord(payload)
  const rawStatus = pickString(record, ['status', 'state'])?.toLowerCase()
  const status: FoTurnStatus =
    rawStatus === 'working' || rawStatus === 'in_progress' || rawStatus === 'pending'
      ? 'working'
      : rawStatus === 'failed' || rawStatus === 'error'
        ? 'failed'
        : 'complete'
  return {
    status,
    conversationId: pickString(record, ['conversationId', 'conversation_id']),
    reply: pickString(record, ['response', 'reply', 'text', 'message', 'progress'])
  }
}

export function parseFoConversations(payload: unknown): FoConversationView[] {
  const record = asRecord(payload)
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(record.conversations)
      ? record.conversations
      : Array.isArray(record.data)
        ? record.data
        : []
  const views: FoConversationView[] = []
  for (const item of list) {
    const entry = asRecord(item)
    const id = pickString(entry, ['id', 'conversationId', 'conversation_id'])
    if (!id) continue
    views.push({
      id,
      title: pickString(entry, ['title', 'name', 'summary']),
      channel: pickString(entry, ['channel', 'source']),
      updatedAt: pickString(entry, ['updatedAt', 'updated_at', 'lastMessageAt'])
    })
  }
  return views
}

export function parseFoConversation(
  payload: unknown,
  fallbackId: string
): { conversation: FoConversationView; messages: FoMessageView[] } {
  const record = asRecord(payload)
  const conversationRecord = asRecord(record.conversation)
  const rawMessages = Array.isArray(record.messages)
    ? record.messages
    : Array.isArray(record.turns)
      ? record.turns
      : []
  const messages: FoMessageView[] = []
  rawMessages.forEach((item, index) => {
    const entry = asRecord(item)
    const content = pickString(entry, ['content', 'text', 'message', 'response'])
    if (!content) return
    messages.push({
      id: pickString(entry, ['id', 'messageId']) ?? `${fallbackId}-${index}`,
      role: pickString(entry, ['role', 'sender', 'author']) ?? 'assistant',
      content,
      createdAt: pickString(entry, ['createdAt', 'created_at', 'timestamp'])
    })
  })
  return {
    conversation: {
      id: pickString(conversationRecord, ['id', 'conversationId']) ??
        pickString(record, ['conversationId', 'conversation_id', 'id']) ??
        fallbackId,
      title: pickString(conversationRecord, ['title', 'name']) ?? pickString(record, ['title']),
      channel: pickString(conversationRecord, ['channel']) ?? pickString(record, ['channel']),
      updatedAt: pickString(conversationRecord, ['updatedAt', 'updated_at'])
    },
    messages
  }
}

function errorStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error)
  if (/\b(401|403|unauthorized|forbidden)\b/i.test(message)) return 401
  if (/\b429\b/.test(message)) return 429
  return 0
}

function failure(error: unknown): { ok: false; status: number; message: string } {
  const status = errorStatus(error)
  return {
    ok: false,
    status,
    message:
      status === 401
        ? 'Fo rejected the API key (check the Wajo key and OG Fo plan)'
        : error instanceof Error
          ? error.message
          : String(error)
  }
}

export async function foAuthStatus(accountId: string): Promise<FoAuthStatus> {
  const account = await readAccount(accountId)
  if (!account) return { accountId, signedIn: false }
  return {
    accountId,
    signedIn: true,
    displayName: account.displayName,
    handle: 'Fo · Wajo',
    conversationId: account.conversationId
  }
}

export async function foListAccounts(): Promise<FoAuthStatus[]> {
  const ids = listVaultKeys(VAULT_PREFIX).map((key) => key.slice(VAULT_PREFIX.length))
  const statuses: FoAuthStatus[] = []
  for (const id of ids) statuses.push(await foAuthStatus(id))
  return statuses.filter((status) => status.signedIn)
}

/** Verify the key against Fo first; only a working key is stored. */
export async function foConfigure(
  accountId: string,
  apiKeyInput: string,
  displayName?: string
): Promise<FoAuthStatus> {
  const apiKey = validateFoApiKey(apiKeyInput)
  if (!apiKey) {
    return { accountId, signedIn: false, detail: 'Wajo API key must start with wak_' }
  }
  try {
    await callFoTool(accountId, apiKey, 'list_fo_conversations', {}, READ_TIMEOUT_MS)
  } catch (error) {
    return { accountId, signedIn: false, detail: failure(error).message }
  }
  const prev = await readAccount(accountId)
  await writeAccount({
    accountId,
    apiKey,
    displayName: displayName?.trim() || prev?.displayName || 'Fo',
    conversationId: prev?.conversationId,
    updatedAt: Date.now()
  })
  return foAuthStatus(accountId)
}

export async function foClearAuth(accountId: string): Promise<FoAuthStatus> {
  if (accountId === '*') {
    for (const key of listVaultKeys(VAULT_PREFIX)) await deleteVaultSecret(key)
    return { accountId, signedIn: false }
  }
  await deleteVaultSecret(vaultKey(accountId))
  return { accountId, signedIn: false }
}

async function rememberConversation(account: StoredFoAccount, conversationId?: string): Promise<void> {
  if (!conversationId || conversationId === account.conversationId) return
  account.conversationId = conversationId
  account.updatedAt = Date.now()
  await writeAccount(account)
}

export async function foAsk(
  accountId: string,
  text: string,
  opts: { conversationId?: string; newConversation?: boolean } = {}
): Promise<FoAskResult> {
  const account = await readAccount(accountId)
  if (!account) return { ok: false, status: 401, message: 'Fo account not configured' }
  const args: Record<string, unknown> = { message: text }
  if (opts.newConversation) args.newConversation = true
  else if (opts.conversationId ?? account.conversationId) {
    args.conversationId = opts.conversationId ?? account.conversationId
  }
  try {
    const payload = extractToolPayload(
      await callFoTool(accountId, account.apiKey, 'ask_fo', args, ASK_TIMEOUT_MS)
    )
    const turn = parseFoTurn(payload)
    await rememberConversation(account, turn.conversationId)
    return { ok: true, ...turn }
  } catch (error) {
    return failure(error)
  }
}

export async function foReply(
  accountId: string,
  opts: { conversationId?: string; waitSeconds?: number } = {}
): Promise<FoAskResult> {
  const account = await readAccount(accountId)
  if (!account) return { ok: false, status: 401, message: 'Fo account not configured' }
  const args: Record<string, unknown> = {}
  const conversationId = opts.conversationId ?? account.conversationId
  if (conversationId) args.conversationId = conversationId
  if (opts.waitSeconds !== undefined) {
    args.waitSeconds = Math.max(0, Math.min(40, Math.floor(opts.waitSeconds)))
  }
  try {
    const payload = extractToolPayload(
      await callFoTool(accountId, account.apiKey, 'get_fo_reply', args, REPLY_TIMEOUT_MS)
    )
    const turn = parseFoTurn(payload)
    await rememberConversation(account, turn.conversationId)
    return { ok: true, ...turn }
  } catch (error) {
    return failure(error)
  }
}

export async function foListConversations(accountId: string): Promise<FoConversationsResult> {
  const account = await readAccount(accountId)
  if (!account) return { ok: false, status: 401, message: 'Fo account not configured' }
  try {
    const payload = extractToolPayload(
      await callFoTool(accountId, account.apiKey, 'list_fo_conversations', {}, READ_TIMEOUT_MS)
    )
    return { ok: true, conversations: parseFoConversations(payload) }
  } catch (error) {
    return failure(error)
  }
}

export async function foGetConversation(
  accountId: string,
  conversationId: string
): Promise<FoConversationResult> {
  const account = await readAccount(accountId)
  if (!account) return { ok: false, status: 401, message: 'Fo account not configured' }
  try {
    const payload = extractToolPayload(
      await callFoTool(accountId, account.apiKey, 'get_fo_conversation', { conversationId }, READ_TIMEOUT_MS)
    )
    return { ok: true, ...parseFoConversation(payload, conversationId) }
  } catch (error) {
    return failure(error)
  }
}
