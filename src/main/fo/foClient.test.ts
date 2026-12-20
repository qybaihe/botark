import { describe, it, expect, vi, beforeEach } from 'vitest'

const vault = new Map<string, string>()

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }))
vi.mock('../securityVault', () => ({
  getVaultSecret: async (key: string) => vault.get(key) ?? null,
  setVaultSecret: async (key: string, value: string) => {
    vault.set(key, value)
  },
  deleteVaultSecret: async (key: string) => {
    vault.delete(key)
  },
  listVaultKeys: (prefix: string) => [...vault.keys()].filter((key) => key.startsWith(prefix))
}))
vi.mock('../muse/accountProxy', () => ({ loadAccountProxyUrl: async () => undefined }))
vi.mock('../proxyTransport', () => ({ proxyFetch: vi.fn() }))

import {
  __setFoToolCallerForTests,
  extractToolPayload,
  foAsk,
  foAuthStatus,
  foConfigure,
  foGetConversation,
  foListConversations,
  foReply,
  parseFoConversation,
  parseFoConversations,
  parseFoTurn,
  validateFoApiKey
} from './foClient'

function toolResult(payload: unknown): unknown {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] }
}

beforeEach(() => {
  vault.clear()
  __setFoToolCallerForTests(null)
})

describe('validateFoApiKey', () => {
  it('accepts wak_ keys and rejects others', () => {
    expect(validateFoApiKey(' wak_test123 ')).toBe('wak_test123')
    expect(validateFoApiKey('sk-test')).toBeNull()
    expect(validateFoApiKey('')).toBeNull()
    expect(validateFoApiKey(undefined)).toBeNull()
  })
})

describe('payload parsing', () => {
  it('extracts JSON text content and structuredContent', () => {
    expect(extractToolPayload(toolResult({ status: 'complete' }))).toEqual({ status: 'complete' })
    expect(extractToolPayload({ structuredContent: { a: 1 } })).toEqual({ a: 1 })
    expect(extractToolPayload({ content: [{ type: 'text', text: 'plain reply' }] })).toEqual({
      response: 'plain reply'
    })
  })

  it('parses turn status, conversation id and reply aliases', () => {
    expect(parseFoTurn({ status: 'working', conversation_id: 'c1', progress: 'Calling…' })).toEqual({
      status: 'working',
      conversationId: 'c1',
      reply: 'Calling…'
    })
    expect(parseFoTurn({ status: 'complete', conversationId: 'c2', response: 'Done' }).status).toBe('complete')
    expect(parseFoTurn({ status: 'failed', message: 'Nope' }).status).toBe('failed')
    expect(parseFoTurn({ response: 'Hi' }).status).toBe('complete')
  })

  it('parses conversation lists and history', () => {
    expect(
      parseFoConversations({ conversations: [{ id: 'c1', title: 'Dentist' }, { title: 'no id' }] })
    ).toEqual([{ id: 'c1', title: 'Dentist', channel: undefined, updatedAt: undefined }])
    const parsed = parseFoConversation(
      { conversationId: 'c1', messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', text: 'Hello' }] },
      'c1'
    )
    expect(parsed.conversation.id).toBe('c1')
    expect(parsed.messages.map((m) => m.content)).toEqual(['Hi', 'Hello'])
  })
})

describe('foConfigure / foAsk / foReply', () => {
  it('verifies the key before storing it and keeps it out of the status', async () => {
    const calls: string[] = []
    __setFoToolCallerForTests(async (_accountId, apiKey, tool) => {
      calls.push(tool)
      expect(apiKey).toBe('wak_test123')
      return toolResult({ conversations: [] })
    })
    const status = await foConfigure('acc-1', 'wak_test123')
    expect(status.signedIn).toBe(true)
    expect(JSON.stringify(status)).not.toContain('wak_test123')
    expect(calls).toEqual(['list_fo_conversations'])
    expect((await foAuthStatus('acc-1')).signedIn).toBe(true)
  })

  it('does not store a rejected key', async () => {
    __setFoToolCallerForTests(async () => {
      throw new Error('HTTP 401 Unauthorized')
    })
    const status = await foConfigure('acc-1', 'wak_bad')
    expect(status.signedIn).toBe(false)
    expect((await foAuthStatus('acc-1')).signedIn).toBe(false)
  })

  it('does not save a key when the MCP tool rejects verification', async () => {
    __setFoToolCallerForTests(async () => ({
      isError: true,
      content: [{ type: 'text', text: 'Task rejected' }]
    }))
    expect(await foConfigure('acc-1', 'wak_test123')).toMatchObject({
      signedIn: false,
      detail: 'Fo reported an MCP tool error'
    })
    expect((await foAuthStatus('acc-1')).signedIn).toBe(false)
  })

  it('does not treat a tool rejection as a reply or store its conversation', async () => {
    __setFoToolCallerForTests(async (_id, _key, tool) =>
      tool === 'list_fo_conversations'
        ? toolResult({ conversations: [] })
        : { isError: true, structuredContent: { conversationId: 'rejected', response: 'Task rejected' } }
    )
    await foConfigure('acc-1', 'wak_test123')
    expect(await foAsk('acc-1', 'Hello')).toMatchObject({ ok: false })
    expect(await foReply('acc-1')).toMatchObject({ ok: false })
    expect((await foAuthStatus('acc-1')).conversationId).toBeUndefined()
  })

  it('asks, remembers the conversation, and polls instead of re-asking', async () => {
    const seen: Array<{ tool: string; args: Record<string, unknown> }> = []
    __setFoToolCallerForTests(async (_accountId, _apiKey, tool, args) => {
      seen.push({ tool, args })
      if (tool === 'list_fo_conversations') return toolResult({ conversations: [] })
      if (tool === 'ask_fo') return toolResult({ status: 'working', conversationId: 'c9', progress: 'On it' })
      if (tool === 'get_fo_reply') return toolResult({ status: 'complete', conversationId: 'c9', response: 'Booked' })
      throw new Error(`unexpected tool ${tool}`)
    })
    await foConfigure('acc-1', 'wak_test123')
    const asked = await foAsk('acc-1', 'Book a dentist')
    expect(asked).toEqual({ ok: true, status: 'working', conversationId: 'c9', reply: 'On it' })
    const reply = await foReply('acc-1', { waitSeconds: 99 })
    expect(reply).toEqual({ ok: true, status: 'complete', conversationId: 'c9', reply: 'Booked' })
    // Polling reuses the remembered conversation and clamps the wait to 40s.
    expect(seen.at(-1)).toEqual({ tool: 'get_fo_reply', args: { conversationId: 'c9', waitSeconds: 40 } })
    // A follow-up ask continues the same conversation.
    await foAsk('acc-1', 'Thanks')
    expect(seen.at(-1)?.args).toEqual({ message: 'Thanks', conversationId: 'c9' })
  })

  it('lists and reads conversations; unconfigured accounts fail closed', async () => {
    expect(await foListConversations('nope')).toEqual({
      ok: false,
      status: 401,
      message: 'Fo account not configured'
    })
    __setFoToolCallerForTests(async (_accountId, _apiKey, tool) => {
      if (tool === 'list_fo_conversations') return toolResult({ conversations: [{ id: 'c1', title: 'Trip' }] })
      if (tool === 'get_fo_conversation') {
        return toolResult({ conversationId: 'c1', messages: [{ role: 'assistant', content: 'Done' }] })
      }
      throw new Error(`unexpected tool ${tool}`)
    })
    await foConfigure('acc-1', 'wak_test123')
    expect(await foListConversations('acc-1')).toEqual({
      ok: true,
      conversations: [{ id: 'c1', title: 'Trip', channel: undefined, updatedAt: undefined }]
    })
    const history = await foGetConversation('acc-1', 'c1')
    expect(history.ok && history.messages[0].content).toBe('Done')
  })
})
