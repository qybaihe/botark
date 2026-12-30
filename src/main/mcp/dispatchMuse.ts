/**
 * Opt-in Meta Muse delegation runner for Dispatch MCP (#376).
 *
 * Isolation boundary (security-critical):
 * - Every delegated task allocates a **brand-new** Muse session via `session.start`
 *   (`{ origin: 'fresh', lifecycle: 'persistent' }`) with **no** prior session id, and sends
 *   only the single delegated task text into that session.
 * - It never lists sessions, never reads the user's active Muse session id, never reads BotArk
 *   chat messages, and never reads `chat.history` for any pre-existing session (`streamChat`'s
 *   own reply-recovery read is scoped strictly to the freshly created session id).
 * - It runs entirely in the main process against the shared native Noise gateway: it never
 *   touches `MuseSessionManager.activeStreams` (which is single-flight per account and would
 *   supersede the user's open turn), never mutates `session.activeSessionId`, and emits no
 *   renderer stream events — so the user's open Muse conversation in BotArk is untouched.
 *   This matches Grok's fresh-conversation delegation (`dispatchGrok.ts`).
 * - Muse Sentinel approvals fail closed: BotArk has no auto-approval path for Muse, and an
 *   externally delegated turn that hits `needs_approval` is immediately cancelled upstream
 *   (`chat.cancel`) and fails with `MUSE_DISPATCH_APPROVAL_ERROR` instead of waiting on or
 *   granting a dangerous operation. The card still surfaces in the user's Decision Inbox.
 * - Per-account proxy resolution is fail-closed before any Muse network I/O.
 * - Aborting `signal` (token revocation/rotation, `stop_run`, timeout, connector stop) cancels
 *   the Muse run upstream via `chat.cancel` for that fresh session id.
 */
import {
  createMuseTurnDeadline,
  MUSE_STREAM_STOPPED,
  streamChat,
  unwrapMuseResult,
  type MuseChatChannel,
  type MuseNativeGateway
} from '../muse-native'
import { abortable } from '../muse-native/lifecycle'
import { extractStartedSessionId } from '../muse-native/sessions'
import { redactProxyCredentials } from '@shared/platformConnectivity'

/** Returned to the external caller when Muse asks for a Sentinel approval mid-delegation. */
export const MUSE_DISPATCH_APPROVAL_ERROR =
  'Meta Muse requested a Sentinel approval for this task. Externally delegated Muse tasks never auto-approve; review the request in BotArk and run it interactively if needed.'

/**
 * Generic, detail-free proxy failure returned to external callers. Stored proxy plaintext (which
 * Node 24 `JSON.parse` errors can echo) and proxy credentials are never included, and the raw
 * detail is not logged.
 */
export const MUSE_DISPATCH_PROXY_ERROR =
  'Meta Muse account proxy configuration could not be read or refused the connection; direct fallback is blocked.'

function toExternalProxyError(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason ?? error
  if (error instanceof Error && error.name === 'ProxyConfigUnreadableError') {
    return new Error(MUSE_DISPATCH_PROXY_ERROR)
  }
  const raw = error instanceof Error ? error.message : String(error)
  const redacted = redactProxyCredentials(raw)
  return new Error(redacted || MUSE_DISPATCH_PROXY_ERROR)
}

export interface DispatchMuseClient {
  accountId: string
  nodeId: string
  gateway: MuseNativeGateway
  chat: MuseChatChannel
}

export interface DispatchMuseDeps {
  /** Fail-closed per-account proxy setup; must throw before any Muse network I/O when unreadable. */
  prepareProxy?: (accountId: string) => Promise<void>
  /** True when the account partition holds a non-empty `hatch_sess` cookie. */
  isSignedIn?: (accountId: string) => Promise<boolean>
  /** Resolve the shared native Muse client for `accountId` (`undefined` = unavailable). */
  getClient?: (accountId: string) => DispatchMuseClient | undefined | Promise<DispatchMuseClient | undefined>
  /** Allocate a brand-new Muse session with no prior session id. */
  startSession?: (client: DispatchMuseClient, signal: AbortSignal) => Promise<string | null>
  /** Stream the single task text into the fresh session and return the assistant reply text. */
  streamTask?: (
    client: DispatchMuseClient,
    input: { sessionId: string; task: string; onApprovalPending: () => void },
    signal: AbortSignal
  ) => Promise<string>
  /** Hard turn deadline override (ms); defaults to the native Muse turn deadline. */
  turnTimeoutMs?: number
}

async function defaultPrepareProxy(accountId: string): Promise<void> {
  const { applyProxyToPartition, loadAccountProxyUrl } = await import('../muse/accountProxy')
  // Applies the account's proxy to its Chromium partition (used by the HTTPS control plane) and
  // locks the partition to a blackhole proxy + throws `ProxyConfigUnreadableError` if unreadable.
  await applyProxyToPartition(accountId)
  // Same fail-closed check for the Node `ws` Noise socket before any connect attempt.
  await loadAccountProxyUrl(accountId)
}

async function defaultIsSignedIn(accountId: string): Promise<boolean> {
  const [{ session: electronSession }, { partitionForAccount }, { hasNonEmptyHatchSession }] = await Promise.all([
    import('electron'),
    import('../webContentsViewManager'),
    import('../muse/museLoginHelpers')
  ])
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  return hasNonEmptyHatchSession(await ses.cookies.get({ name: 'hatch_sess' }))
}

async function defaultGetClient(accountId: string): Promise<DispatchMuseClient | undefined> {
  return (await import('../muse/museIpc')).getSharedMuseNativeClient(accountId)
}

/**
 * Create a fresh Muse session. Deliberately sends only the origin/lifecycle payload — never a
 * prior `session_id`, `thread_id`, or any history parameter.
 */
async function defaultStartSession(client: DispatchMuseClient, signal: AbortSignal): Promise<string | null> {
  const raw = await abortable(signal, () =>
    client.gateway.request(
      'session.start',
      { method: '/api/session/start', params: { origin: 'fresh', lifecycle: 'persistent' } },
      undefined,
      signal
    )
  )
  return extractStartedSessionId(unwrapMuseResult(raw))
}

async function defaultStreamTask(
  client: DispatchMuseClient,
  input: { sessionId: string; task: string; onApprovalPending: () => void },
  signal: AbortSignal,
  turnTimeoutMs?: number
): Promise<string> {
  // Bridge the caller's abort (revocation / stop_run / timeout) into a Muse stop reason so
  // `streamChat` cancels the run upstream (`chat.cancel`) instead of leaving it running.
  const turn = new AbortController()
  const onAbort = (): void => turn.abort(MUSE_STREAM_STOPPED)
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  const deadline = createMuseTurnDeadline({
    signal: turn.signal,
    ...(turnTimeoutMs !== undefined ? { timeoutMs: turnTimeoutMs } : {})
  })
  try {
    const result = await streamChat(
      client.gateway,
      client.chat,
      {
        text: input.task,
        nodeId: client.nodeId,
        sessionId: input.sessionId,
        // Each delegation owns a dedicated fresh session id, so cancelling can never hit another turn.
        canCancel: () => true,
        onApprovalPending: () => {
          input.onApprovalPending()
          turn.abort(MUSE_STREAM_STOPPED)
        }
      },
      // Deliberately discard updates: delegated replies are returned only over MCP, never
      // injected into the user's visible BotArk transcript.
      () => undefined,
      { deadline: deadline.signal }
    )
    return result.text
  } finally {
    signal.removeEventListener('abort', onAbort)
    deadline.dispose()
  }
}

/**
 * Run one externally delegated task against a Meta Muse account inside a brand-new Muse session.
 * Throws on proxy failure, sign-out, missing fresh session, Sentinel approval, abort, or empty reply.
 */
export async function runDelegatedMuseTask(
  accountId: string,
  task: string,
  signal: AbortSignal,
  deps: DispatchMuseDeps = {}
): Promise<string> {
  signal.throwIfAborted()
  const prepareProxy = deps.prepareProxy ?? defaultPrepareProxy
  const isSignedIn = deps.isSignedIn ?? defaultIsSignedIn
  const getClient = deps.getClient ?? defaultGetClient
  const startSession = deps.startSession ?? defaultStartSession
  const streamTask = deps.streamTask ?? ((client, input, turnSignal) =>
    defaultStreamTask(client, input, turnSignal, deps.turnTimeoutMs))

  // Fail closed on an unreadable or refusing proxy before touching the Muse gateway.
  try {
    await abortable(signal, () => prepareProxy(accountId))
  } catch (error) {
    throw toExternalProxyError(error, signal)
  }
  if (!(await abortable(signal, () => isSignedIn(accountId)))) {
    throw new Error('Meta Muse account is not signed in. Sign in to Muse in BotArk before delegating tasks.')
  }
  signal.throwIfAborted()

  const client = await getClient(accountId)
  if (!client) {
    throw new Error('Meta Muse is unavailable because no BotArk desktop window is running.')
  }
  try {
    await abortable(signal, () => client.gateway.connect())
  } catch (error) {
    throw toExternalProxyError(error, signal)
  }

  const sessionId = await startSession(client, signal)
  signal.throwIfAborted()
  // Fail closed: never fall back to an implicit or previously active Muse session.
  if (!sessionId || !sessionId.trim()) {
    throw new Error('Meta Muse did not allocate a fresh session for the delegated task.')
  }

  let approvalRequested = false
  let reply: string
  try {
    reply = await streamTask(
      client,
      {
        sessionId: sessionId.trim(),
        task,
        onApprovalPending: () => {
          approvalRequested = true
        }
      },
      signal
    )
  } catch (error) {
    if (approvalRequested) throw new Error(MUSE_DISPATCH_APPROVAL_ERROR)
    if (signal.aborted) throw signal.reason ?? new Error('Delegated Meta Muse task aborted.')
    throw error
  }
  if (approvalRequested) throw new Error(MUSE_DISPATCH_APPROVAL_ERROR)
  signal.throwIfAborted()
  if (!reply.trim()) throw new Error('The Meta Muse bot did not return a text reply.')
  return reply
}
