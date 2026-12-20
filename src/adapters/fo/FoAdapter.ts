import { getBotHubBridge } from '../meta-muse/electronBridge'
import {
  AdapterError,
  type AdapterEvent,
  type AdapterListener,
  type ConnectionStatus,
  type IncomingMessage,
  type OutgoingMessage,
  type PlatformAccount,
  type PlatformAdapter,
  type SendReceipt,
  type Unsubscribe
} from '../types'
import type { FoBridge } from '@shared/bridge'

/** Fo turns can involve phone calls; allow a long wait before giving up. */
const REPLY_TIMEOUT_MS = 15 * 60_000
const POLL_WAIT_SECONDS = 40

/** Stop waiting in the renderer; the IPC and Fo task may still finish remotely. */
function waitLocally<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
    if (signal.aborted) onAbort()
  })
}

/**
 * Fo by Wajo adapter.
 *
 * Sending calls `ask_fo` through Main (the API key never reaches the
 * renderer). ask_fo waits server-side; while the turn is `working` we poll
 * `get_fo_reply` — re-asking would start a second task. The Fo conversation
 * id is the BotArk session id, so follow-ups continue the same thread.
 */
export class FoAdapter implements PlatformAdapter {
  readonly id = 'fo' as const
  readonly name = 'Fo'

  private readonly accounts = new Map<string, PlatformAccount>()
  private readonly statuses = new Map<string, ConnectionStatus>()
  private readonly listeners = new Set<AdapterListener>()
  private readonly conversationByAccount = new Map<string, string>()

  private bridge(): FoBridge {
    const bridge = getBotHubBridge()?.fo
    if (!bridge) throw new AdapterError('not-connected', 'Fo bridge unavailable (Electron main required)')
    return bridge
  }

  async listAccounts(): Promise<PlatformAccount[]> {
    try {
      const list = await this.bridge().listAccounts()
      const live = new Set<string>()
      for (const item of list) {
        if (!item.signedIn) continue
        live.add(item.accountId)
        this.accounts.set(item.accountId, {
          id: item.accountId,
          platformId: 'fo',
          displayName: item.displayName ?? 'Fo',
          handle: item.handle ?? 'Fo · Wajo'
        })
        if (item.conversationId) this.conversationByAccount.set(item.accountId, item.conversationId)
      }
      for (const id of [...this.accounts.keys()]) {
        if (!live.has(id)) {
          this.accounts.delete(id)
          this.statuses.delete(id)
          this.conversationByAccount.delete(id)
        }
      }
      return [...this.accounts.values()]
    } catch {
      return []
    }
  }

  async connect(accountId: string): Promise<ConnectionStatus> {
    const status = await this.bridge().authStatus(accountId)
    if (status.signedIn) {
      this.accounts.set(accountId, {
        id: accountId,
        platformId: 'fo',
        displayName: status.displayName ?? 'Fo',
        handle: status.handle ?? 'Fo · Wajo'
      })
      if (status.conversationId) this.conversationByAccount.set(accountId, status.conversationId)
    }
    const next: ConnectionStatus = status.signedIn ? 'online' : 'offline'
    this.setStatus(accountId, next, status.detail)
    return next
  }

  async disconnect(accountId: string): Promise<void> {
    this.setStatus(accountId, 'offline')
  }

  async sendMessage(message: OutgoingMessage): Promise<SendReceipt> {
    message.signal?.throwIfAborted()
    const bridge = this.bridge()
    const asked = await waitLocally(bridge.ask({
      accountId: message.accountId,
      text: message.text,
      conversationId: message.sessionId,
      newConversation: !message.sessionId
    }), message.signal)
    message.signal?.throwIfAborted()
    if (!asked.ok) {
      throw new AdapterError(asked.status === 401 ? 'not-connected' : 'network', asked.message)
    }
    const acceptedAt = Date.now()
    const conversationId = asked.conversationId ?? message.sessionId
    if (conversationId) this.conversationByAccount.set(message.accountId, conversationId)
    message.onAccepted?.()
    this.setStatus(message.accountId, 'busy')
    this.emit({
      type: 'typing',
      conversationId: message.conversationId,
      sessionId: conversationId,
      accountId: message.accountId,
      isTyping: true
    })

    try {
      let turn = asked
      const deadline = Date.now() + REPLY_TIMEOUT_MS
      while (turn.status === 'working') {
        if (Date.now() >= deadline) {
          return {
            messageId: `fo-${acceptedAt}`,
            acceptedAt,
            sessionId: conversationId,
            noReply: true
          }
        }
        message.signal?.throwIfAborted()
        const next = await waitLocally(bridge.reply({
          accountId: message.accountId,
          conversationId: turn.conversationId ?? conversationId,
          waitSeconds: POLL_WAIT_SECONDS
        }), message.signal)
        message.signal?.throwIfAborted()
        if (!next.ok) {
          throw new AdapterError('no-reply', next.message)
        }
        turn = next
        if (turn.conversationId) this.conversationByAccount.set(message.accountId, turn.conversationId)
      }
      message.signal?.throwIfAborted()
      if (turn.status === 'failed') {
        throw new AdapterError('no-reply', turn.reply ?? 'Fo could not complete the task')
      }
      const text = (turn.reply ?? '').trim()
      if (text) {
        const incoming: IncomingMessage = {
          id: `fo_${turn.conversationId ?? conversationId ?? acceptedAt}_${acceptedAt}`,
          conversationId: message.conversationId,
          sessionId: turn.conversationId ?? conversationId,
          accountId: message.accountId,
          text,
          createdAt: Date.now()
        }
        this.emit({ type: 'message', message: incoming })
      }
      return {
        messageId: `fo-${acceptedAt}`,
        acceptedAt,
        sessionId: turn.conversationId ?? conversationId,
        noReply: !text
      }
    } finally {
      this.emit({
        type: 'typing',
        conversationId: message.conversationId,
        sessionId: conversationId,
        accountId: message.accountId,
        isTyping: false
      })
      this.setStatus(message.accountId, 'online')
    }
  }

  getStatus(accountId: string): ConnectionStatus {
    return this.statuses.get(accountId) ?? 'offline'
  }

  subscribe(listener: AdapterListener): Unsubscribe {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onMessage(listener: (message: IncomingMessage) => void): Unsubscribe {
    return this.subscribe((event) => {
      if (event.type === 'message') listener(event.message)
    })
  }

  private emit(event: AdapterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[fo] listener failed', error)
      }
    }
  }

  private setStatus(accountId: string, status: ConnectionStatus, detail?: string): void {
    this.statuses.set(accountId, status)
    this.emit({ type: 'status', accountId, status, detail })
  }
}

export function createFoAdapter(): FoAdapter {
  return new FoAdapter()
}
