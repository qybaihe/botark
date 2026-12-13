/**
 * Native Orca (https://orca.dev) client for the Electron main process.
 *
 * Talks to a running Orca runtime exclusively through the documented `orca`
 * CLI (https://orca.dev/docs/cli/reference) with `--json` output:
 *
 *   orca status --json
 *   orca bot list --json
 *   orca bot chats --bot <name> --json
 *   orca agent send orca_session_id:<id> "<text>" --json
 *   orca agent wait <request-id> --timeout <seconds> --json
 *   orca agent read orca_session_id:<id> --json
 *
 * A paired Remote Orca Server is selected with `--environment <host>`.
 * Commands run via `execFile` with an argument array — never a shell — so
 * bot names and message text cannot be interpreted by a shell.
 *
 * SCHEMA: `status`, `bot list`, `bot chats`, `agent send`, and
 * `agent read` verified against Orca v1.4.305 (2026-12-13): envelope
 * `{ id, ok, result, _meta }`, bots under `result.bots` with
 * `id`/`name`/`agent`/`specialty`, chats under `result.chats` with
 * `id`/`title`/`lastActivityAt` (ms epoch)/`home`/`closed`, send request
 * id nested at `result.receipt.requestId`, read entries under
 * `result.entries` (`kind: 'tool' | 'message'`, `role`, `text`; no ids or
 * timestamps). `agent wait` output still assumed:
 * the CLI reference documents the commands and flags above but not the exact
 * JSON field names. The parsers below therefore accept the plausible shapes
 * (bare arrays, `{ bots: [...] }` / `{ chats: [...] }` wrappers, `name`/`id`
 * style fields, `requestId`/`request_id`, nested `result`/`data` envelopes)
 * and ignore everything else. Fixture tests pin the accepted variants; when
 * a real install is available, capture its output and tighten these parsers.
 */
import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { posix } from 'node:path'
import type { OrcaBotInfo, OrcaChatInfo, OrcaHistoryMessage } from '@shared/ipc'

export interface OrcaClientConfig {
  /** Path to the `orca` binary; empty/omitted means `orca` from PATH. */
  binaryPath?: string
  /** Paired Remote Orca Server name (`--environment <host>`); empty = local. */
  environment?: string
}

export type OrcaErrorCode =
  | 'cli-missing'
  | 'cli-failed'
  | 'invalid-json'
  | 'timeout'
  | 'aborted'
  | 'no-chat'
  | 'no-reply'

export class OrcaCliError extends Error {
  readonly code: OrcaErrorCode
  readonly exitCode?: number
  readonly stderr?: string

  constructor(code: OrcaErrorCode, message: string, opts?: { exitCode?: number; stderr?: string }) {
    super(message)
    this.name = 'OrcaCliError'
    this.code = code
    this.exitCode = opts?.exitCode
    this.stderr = opts?.stderr
  }
}

export interface OrcaRunResult {
  stdout: string
  stderr: string
  exitCode: number
}

/** Injectable process runner so parsers/flows are unit-testable without Orca. */
export type OrcaRunner = (
  binary: string,
  args: string[],
  opts: { timeoutMs: number; signal?: AbortSignal }
) => Promise<OrcaRunResult>

export const defaultOrcaRunner: OrcaRunner = (binary, args, { timeoutMs, signal }) =>
  new Promise<OrcaRunResult>((resolve, reject) => {
    execFile(
      binary,
      args,
      { timeout: timeoutMs, signal, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 })
          return
        }
        const err = error as NodeJS.ErrnoException & { code?: string | number; killed?: boolean }
        if (err.code === 'ENOENT') {
          reject(
            new OrcaCliError(
              'cli-missing',
              `Orca CLI not found (${binary}). Install Orca and register the CLI under Settings → General → Orca CLI, or set the binary path.`
            )
          )
          return
        }
        if (err.name === 'AbortError' || signal?.aborted) {
          reject(new OrcaCliError('aborted', 'Orca CLI command aborted'))
          return
        }
        if (err.killed) {
          reject(new OrcaCliError('timeout', `Orca CLI timed out after ${Math.round(timeoutMs / 1000)}s: ${binary} ${args.join(' ')}`))
          return
        }
        // Non-zero exit: hand stdout/stderr back so callers that expect a
        // JSON verdict on stdout (e.g. `agent wait` exit 2 = timed_out)
        // can still parse it.
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode: typeof err.code === 'number' ? err.code : 1
        })
      }
    )
  })

/** Default binary name: `orca` on macOS/Windows, `orca-ide` on Linux. */
export function defaultOrcaBinary(platform: string = process.platform): string {
  return platform === 'linux' ? 'orca-ide' : 'orca'
}

/**
 * Well-known install locations probed when no explicit binary path is set.
 * GUI apps launched from Finder/Dock inherit a minimal PATH that usually
 * excludes ~/.local/bin (where Orca registers its macOS shim) and
 * /usr/local/bin / /opt/homebrew/bin, so a bare `orca` lookup fails even
 * though the CLI is installed.
 */
export function orcaBinaryCandidates(
  platform: string = process.platform,
  home: string = homedir()
): string[] {
  const name = defaultOrcaBinary(platform)
  if (platform === 'win32') return []
  return [posix.join(home, '.local', 'bin', name), `/usr/local/bin/${name}`, `/opt/homebrew/bin/${name}`]
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveOrcaBinary(
  config: OrcaClientConfig,
  probe: (path: string) => boolean = isExecutable,
  platform: string = process.platform,
  home: string = homedir()
): string {
  const trimmed = config.binaryPath?.trim()
  if (trimmed) return trimmed
  for (const candidate of orcaBinaryCandidates(platform, home)) {
    if (probe(candidate)) return candidate
  }
  return defaultOrcaBinary(platform)
}

const DEFAULT_TIMEOUT_MS = 30_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/** Unwrap `{ result: ... }` / `{ data: ... }` envelopes some CLIs emit. */
function unwrapEnvelope(value: unknown): unknown {
  let current = value
  for (let depth = 0; depth < 3 && isRecord(current); depth++) {
    const inner = current.result ?? current.data
    if (inner === undefined || inner === current) break
    // Only unwrap when the envelope carries no payload fields of its own
    // that the parsers look for.
    const keys = Object.keys(current).filter(
      (k) => k !== 'result' && k !== 'data' && k !== 'ok' && k !== 'id' && k !== '_meta'
    )
    if (keys.length > 0) break
    current = inner
  }
  return current
}

function listFrom(value: unknown, wrapperKeys: string[]): unknown[] {
  const unwrapped = unwrapEnvelope(value)
  if (Array.isArray(unwrapped)) return unwrapped
  if (isRecord(unwrapped)) {
    for (const key of wrapperKeys) {
      if (Array.isArray(unwrapped[key])) return unwrapped[key] as unknown[]
    }
    if (Array.isArray(unwrapped.items)) return unwrapped.items
  }
  return []
}

/** Parse `orca bot list --json` output (assumed schema, see header). */
export function parseOrcaBotList(value: unknown): OrcaBotInfo[] {
  const bots: OrcaBotInfo[] = []
  for (const entry of listFrom(value, ['bots', 'agents'])) {
    if (typeof entry === 'string' && entry.trim()) {
      bots.push({ name: entry.trim() })
      continue
    }
    if (!isRecord(entry)) continue
    const name = asString(entry.name) ?? asString(entry.bot) ?? asString(entry.id)
    if (!name) continue
    bots.push({
      name,
      id: asString(entry.id),
      model: asString(entry.model) ?? asString(entry.modelId) ?? asString(entry.agent),
      description: asString(entry.description) ?? asString(entry.purpose) ?? asString(entry.specialty)
    })
  }
  return bots
}

/** Parse `orca bot chats --bot <name> --json` output (verified v1.4.305). */
export function parseOrcaChatList(value: unknown): OrcaChatInfo[] {
  const chats: OrcaChatInfo[] = []
  for (const entry of listFrom(value, ['chats', 'conversations', 'sessions'])) {
    if (typeof entry === 'string' && entry.trim()) {
      chats.push({ id: entry.trim() })
      continue
    }
    if (!isRecord(entry)) continue
    const rawSession =
      asString(entry.orcaSessionId) ??
      asString(entry.orca_session_id) ??
      asString(entry.sessionId) ??
      asString(entry.session_id)
    const sessionId = rawSession?.replace(/^orca_session_id:/, '')
    const id = asString(entry.id) ?? asString(entry.chatId) ?? asString(entry.chat_id) ?? sessionId
    if (!id) continue
    const updatedAt =
      typeof entry.updatedAt === 'string' || typeof entry.updatedAt === 'number'
        ? entry.updatedAt
        : typeof entry.updated_at === 'string' || typeof entry.updated_at === 'number'
          ? entry.updated_at
          : typeof entry.lastActivityAt === 'string' || typeof entry.lastActivityAt === 'number'
            ? entry.lastActivityAt
            : undefined
    chats.push({
      id,
      sessionId,
      title: asString(entry.title) ?? asString(entry.name),
      updatedAt,
      home: typeof entry.home === 'boolean' ? entry.home : undefined,
      closed: typeof entry.closed === 'boolean' ? entry.closed : undefined
    })
  }
  return chats
}

/** Parse `orca status --json` (assumed schema): version + reachability. */
export function parseOrcaStatus(value: unknown): { version?: string; host?: string } {
  const unwrapped = unwrapEnvelope(value)
  if (!isRecord(unwrapped)) return {}
  const runtime = isRecord(unwrapped.runtime) ? unwrapped.runtime : undefined
  const target = isRecord(unwrapped.target) ? unwrapped.target : undefined
  return {
    version:
      asString(unwrapped.version) ??
      asString(unwrapped.appVersion) ??
      (runtime ? asString(runtime.appVersion) : undefined),
    host:
      asString(unwrapped.host) ??
      asString(unwrapped.hostname) ??
      asString(unwrapped.name) ??
      (target ? asString(target.environment) : undefined)
  }
}

/**
 * Parse `orca agent send ... --json`: the docs say it "reports the message
 * as accepted … and prints a request ID". Accept `requestId`/`request_id`/
 * `id`, optionally nested.
 */
export function parseOrcaSendReceipt(value: unknown): { requestId?: string; accepted: boolean } {
  const unwrapped = unwrapEnvelope(value)
  if (!isRecord(unwrapped)) return { accepted: false }
  const receipt = isRecord(unwrapped.receipt) ? unwrapped.receipt : undefined
  const mutation = isRecord(unwrapped.mutation) ? unwrapped.mutation : undefined
  const requestId =
    asString(unwrapped.requestId) ??
    asString(unwrapped.request_id) ??
    (receipt ? asString(receipt.requestId) : undefined) ??
    (mutation ? asString(mutation.requestId) : undefined)
  const status = asString(unwrapped.status) ?? asString(unwrapped.state) ?? asString(unwrapped.outcome)
  const accepted =
    unwrapped.accepted === true ||
    status === 'accepted' ||
    status === 'queued' ||
    status === 'running' ||
    Boolean(requestId)
  return { requestId, accepted }
}

export type OrcaWaitOutcome = 'done' | 'timed_out' | 'unproven' | 'fenced' | 'refused' | 'unknown'

/**
 * Parse `orca agent wait <request-id> --json`. Documented outcomes:
 * `done` (only `success` means it answered; `shared` joined another turn),
 * `timed_out`, `unproven`, `fenced`, `refused`. Exit 0 only for `done`,
 * 2 for `timed_out`, 1 otherwise.
 */
export function parseOrcaWait(value: unknown, exitCode: number): {
  outcome: OrcaWaitOutcome
  answered: boolean
  replyText?: string
} {
  const unwrapped = unwrapEnvelope(value)
  let outcome: OrcaWaitOutcome = 'unknown'
  let detail: string | undefined
  let replyText: string | undefined
  if (isRecord(unwrapped)) {
    const raw =
      asString(unwrapped.outcome) ?? asString(unwrapped.status) ?? asString(unwrapped.state) ?? asString(unwrapped.result)
    if (raw === 'done' || raw === 'success' || raw === 'shared' || raw === 'completed') {
      outcome = 'done'
      detail = raw
    } else if (raw === 'timed_out' || raw === 'timeout' || raw === 'timed-out') {
      outcome = 'timed_out'
    } else if (raw === 'unproven' || raw === 'fenced' || raw === 'refused') {
      outcome = raw
    }
    detail = detail ?? asString(unwrapped.detail) ?? asString(unwrapped.turnOutcome)
    replyText =
      asString(unwrapped.reply) ?? asString(unwrapped.replyText) ?? asString(unwrapped.text) ?? asString(unwrapped.answer)
  }
  if (outcome === 'unknown') {
    if (exitCode === 0) outcome = 'done'
    else if (exitCode === 2) outcome = 'timed_out'
  }
  const answered = outcome === 'done' && detail !== 'shared' ? true : outcome === 'done'
  return { outcome, answered, replyText }
}

/**
 * Extract the latest assistant reply from `orca agent read --json`
 * (assumed schema): a messages/turns array with role + text/content, or a
 * plain `text`/`reply` field.
 */
export function parseOrcaReadReply(value: unknown): string | undefined {
  const unwrapped = unwrapEnvelope(value)
  if (typeof unwrapped === 'string' && unwrapped.trim()) return unwrapped.trim()
  if (!isRecord(unwrapped)) return undefined
  const direct = asString(unwrapped.reply) ?? asString(unwrapped.replyText) ?? asString(unwrapped.answer)
  if (direct) return direct
  const messages = listFrom(unwrapped, ['messages', 'turns', 'entries', 'history'])
  for (let i = messages.length - 1; i >= 0; i--) {
    const entry = messages[i]
    if (!isRecord(entry)) continue
    const role = asString(entry.role) ?? asString(entry.author) ?? asString(entry.kind)
    if (role && role !== 'assistant' && role !== 'agent' && role !== 'bot' && role !== 'model') continue
    const text =
      asString(entry.text) ??
      asString(entry.content) ??
      asString(entry.body) ??
      asString(entry.message)
    if (text) return text
  }
  return asString(unwrapped.text)
}

/** FNV-1a hash, base36 — stable message ids without a crypto dependency. */
function orcaHash(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

function parseOrcaTimestamp(entry: Record<string, unknown>): number | undefined {
  for (const key of ['createdAt', 'timestamp', 'ts', 'at', 'time']) {
    const value = entry[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      // Seconds vs ms epoch: current ms values are ~1.8e12, seconds ~1.8e9.
      return value < 1e11 ? Math.round(value * 1000) : Math.round(value)
    }
    if (typeof value === 'string' && value.trim()) {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

/**
 * Parse `orca agent read --json` into chat history (verified v1.4.305):
 * `result.entries[]` mixing `{ kind: 'tool', name, state }` with
 * `{ kind: 'message', role: 'user' | 'assistant', text }`. Tool entries and
 * literal `NO_REPLY` assistant entries are skipped. Verified entries carry
 * no id or timestamp, so ids are content-derived (session + role + text +
 * occurrence among identical messages) — stable across re-reads of the same
 * transcript window, so re-hydration never duplicates.
 */
export function parseOrcaHistory(value: unknown, sessionId?: string): OrcaHistoryMessage[] {
  const messages: OrcaHistoryMessage[] = []
  const occurrences = new Map<string, number>()
  for (const entry of listFrom(value, ['entries', 'messages', 'turns', 'history'])) {
    if (!isRecord(entry)) continue
    const kind = asString(entry.kind)
    if (kind && kind !== 'message') continue
    const rawRole = asString(entry.role) ?? asString(entry.author)
    const role =
      rawRole === 'user'
        ? 'user'
        : rawRole === 'assistant' || rawRole === 'agent' || rawRole === 'bot' || rawRole === 'model'
          ? 'assistant'
          : undefined
    if (!role) continue
    const text =
      typeof entry.text === 'string'
        ? entry.text
        : typeof entry.content === 'string'
          ? entry.content
          : typeof entry.body === 'string'
            ? entry.body
            : ''
    if (!text.trim()) continue
    if (role === 'assistant' && text.trim() === 'NO_REPLY') continue
    const cliId = asString(entry.id) ?? asString(entry.messageId) ?? asString(entry.message_id)
    let id: string
    if (cliId) {
      id = `orca_${cliId}`
    } else {
      const key = `${sessionId ?? ''}|${role}|${text}`
      const occurrence = occurrences.get(key) ?? 0
      occurrences.set(key, occurrence + 1)
      id = `orca_h_${orcaHash(key)}_${occurrence}`
    }
    const createdAt = parseOrcaTimestamp(entry)
    messages.push({ id, role, text, ...(createdAt !== undefined ? { createdAt } : {}) })
  }
  return messages
}

/** Cap on history messages returned to the renderer (latest N). */
export const ORCA_HISTORY_LIMIT = 200

export interface OrcaSendResult {
  /** CLI request id from `agent send`, when reported. */
  requestId?: string
  sessionId: string
  replyText?: string
  /** Turn finished but no reply text could be extracted. */
  noReply: boolean
  waitOutcome: OrcaWaitOutcome
}

export class OrcaCliClient {
  private readonly config: OrcaClientConfig
  private readonly runner: OrcaRunner

  constructor(config: OrcaClientConfig = {}, runner: OrcaRunner = defaultOrcaRunner) {
    this.config = config
    this.runner = runner
  }

  get binary(): string {
    return resolveOrcaBinary(this.config)
  }

  private args(base: string[]): string[] {
    const environment = this.config.environment?.trim().replace(/^--environment[=\s]+/, '')
    return environment ? [...base, '--environment', environment] : base
  }

  private async runJson(
    base: string[],
    opts?: { timeoutMs?: number; signal?: AbortSignal; allowNonZero?: boolean }
  ): Promise<{ value: unknown; exitCode: number }> {
    const args = [...this.args(base), '--json']
    const result = await this.runner(this.binary, args, {
      timeoutMs: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: opts?.signal
    })
    const stdout = result.stdout.trim()
    let value: unknown
    if (stdout) {
      try {
        value = JSON.parse(stdout)
      } catch {
        throw new OrcaCliError(
          'invalid-json',
          `Orca CLI returned non-JSON output for \`${this.binary} ${args.join(' ')}\`: ${stdout.slice(0, 200)}`,
          { exitCode: result.exitCode, stderr: result.stderr }
        )
      }
    }
    if (result.exitCode !== 0 && !opts?.allowNonZero) {
      const detail =
        (isRecord(value) && (asString(value.error) ?? asString(value.message))) ||
        result.stderr.trim() ||
        stdout.slice(0, 200)
      throw new OrcaCliError(
        'cli-failed',
        `Orca CLI failed (exit ${result.exitCode}): ${this.binary} ${args.join(' ')}${detail ? ` — ${detail}` : ''}`,
        { exitCode: result.exitCode, stderr: result.stderr }
      )
    }
    return { value, exitCode: result.exitCode }
  }

  async status(signal?: AbortSignal): Promise<{ version?: string; host?: string }> {
    const { value } = await this.runJson(['status'], { signal })
    return parseOrcaStatus(value)
  }

  async listBots(signal?: AbortSignal): Promise<OrcaBotInfo[]> {
    const { value } = await this.runJson(['bot', 'list'], { signal })
    return parseOrcaBotList(value)
  }

  async listChats(botName: string, signal?: AbortSignal): Promise<OrcaChatInfo[]> {
    const { value } = await this.runJson(['bot', 'chats', '--bot', botName], { signal })
    return parseOrcaChatList(value)
  }

  /**
   * Resolve the chat session to message for a bot.
   *
   * Prefer the owner's non-closed Home chat (`home: true`): a bot's most
   * recent chat is often an automation thread (scheduled watcher/tidy runs),
   * and user messages must never land in those. Only when no Home chat is
   * reported do we fall back to the most recently active non-closed chat.
   * Within the preferred group, a chat reporting an explicit session id
   * wins; otherwise its chat id is the `orca_session_id:` target.
   */
  async resolveBotSession(botName: string, signal?: AbortSignal): Promise<string> {
    const chats = await this.listChats(botName, signal)
    const open = chats.filter((c) => !c.closed)
    if (open.length === 0) {
      throw new OrcaCliError(
        'no-chat',
        chats.length === 0
          ? `Orca bot "${botName}" has no chats yet. Open its chat in Orca once, then try again.`
          : `Orca bot "${botName}" has no open chats. Open its Home chat in Orca, then try again.`
      )
    }
    const byRecency = (a: OrcaChatInfo, b: OrcaChatInfo): number => {
      const ta = typeof a.updatedAt === 'number' ? a.updatedAt : Date.parse(String(a.updatedAt ?? '')) || 0
      const tb = typeof b.updatedAt === 'number' ? b.updatedAt : Date.parse(String(b.updatedAt ?? '')) || 0
      return tb - ta
    }
    const home = open.filter((c) => c.home).sort(byRecency)
    const preferred = home.length > 0 ? home : [...open].sort(byRecency)
    const chat = preferred.find((c) => c.sessionId) ?? preferred[0]!
    return chat.sessionId ?? chat.id
  }

  /**
   * Read the bot's Home chat history via `agent read`, so messages sent
   * outside BotArk (Orca app, automations reporting to Home) sync in
   * without waiting for the next BotArk send. Latest
   * {@link ORCA_HISTORY_LIMIT} messages; ids are computed over the full
   * transcript before capping so they stay stable as new messages append.
   */
  async getHistory(
    botName: string,
    signal?: AbortSignal
  ): Promise<{ sessionId: string; messages: OrcaHistoryMessage[] }> {
    const sessionId = await this.resolveBotSession(botName, signal)
    const { value } = await this.runJson(['agent', 'read', `orca_session_id:${sessionId}`], { signal })
    const messages = parseOrcaHistory(value, sessionId)
    return { sessionId, messages: messages.slice(-ORCA_HISTORY_LIMIT) }
  }

  /**
   * Send a message to a bot chat and wait for the turn to finish.
   * `onAccepted` fires as soon as `agent send` reports acceptance — after
   * that point a failure is a missing reply, never "not sent".
   */
  async sendAndWait(args: {
    botName: string
    sessionId?: string
    text: string
    waitTimeoutSeconds?: number
    signal?: AbortSignal
    onAccepted?: (requestId?: string) => void
  }): Promise<OrcaSendResult> {
    const sessionId = args.sessionId?.replace(/^orca_session_id:/, '') ||
      (await this.resolveBotSession(args.botName, args.signal))
    const target = `orca_session_id:${sessionId}`
    // Baseline: latest assistant text before sending, so a transcript
    // read-back can never surface a stale earlier reply as this turn's.
    const baseline = await this.runJson(['agent', 'read', target], { signal: args.signal })
      .then((read) => parseOrcaReadReply(read.value))
      .catch(() => undefined)
    const sent = await this.runJson(['agent', 'send', target, args.text], { signal: args.signal })
    const receipt = parseOrcaSendReceipt(sent.value)
    if (!receipt.accepted) {
      throw new OrcaCliError('cli-failed', 'Orca CLI did not report the message as accepted')
    }
    args.onAccepted?.(receipt.requestId)

    const waitSeconds = Math.min(600, Math.max(1, Math.round(args.waitTimeoutSeconds ?? 300)))
    let waitOutcome: OrcaWaitOutcome = 'unknown'
    let replyText: string | undefined
    if (receipt.requestId) {
      const waited = await this.runJson(
        ['agent', 'wait', receipt.requestId, '--timeout', String(waitSeconds)],
        { timeoutMs: (waitSeconds + 30) * 1000, signal: args.signal, allowNonZero: true }
      )
      const parsed = parseOrcaWait(waited.value, waited.exitCode)
      waitOutcome = parsed.outcome
      replyText = parsed.replyText
      if (waitOutcome === 'refused' || waitOutcome === 'fenced') {
        throw new OrcaCliError(
          'no-reply',
          waitOutcome === 'refused'
            ? 'The Orca agent refused the message before starting a turn'
            : 'The Orca chat conversation was replaced while waiting for the reply'
        )
      }
    }
    // Agents use the literal token NO_REPLY to stay silent in a chat; it is
    // not a message for the user. Treat it as a no-reply receipt, and do
    // not read the transcript back (its latest assistant entry could be a
    // stale earlier reply).
    const waitSaidNoReply = replyText?.trim() === 'NO_REPLY'
    if (waitSaidNoReply) replyText = undefined
    if (!replyText && !waitSaidNoReply && waitOutcome !== 'timed_out') {
      // `agent wait` reports the turn outcome; the reply text itself is
      // read back from the chat transcript.
      const read = await this.runJson(['agent', 'read', target], { signal: args.signal }).catch(
        () => null
      )
      if (read) {
        const candidate = parseOrcaReadReply(read.value)
        replyText = candidate && candidate !== baseline ? candidate : undefined
      }
    }
    if (replyText?.trim() === 'NO_REPLY') replyText = undefined
    return {
      requestId: receipt.requestId,
      sessionId,
      replyText,
      noReply: !replyText,
      waitOutcome
    }
  }
}
