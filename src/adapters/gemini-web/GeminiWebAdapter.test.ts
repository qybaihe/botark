import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GeminiWebMainEvent, GeminiWebSendRequest } from '@shared/ipc'
import type { AdapterEvent } from '../types'
import { GeminiWebAdapter } from './GeminiWebAdapter'

const listeners = new Set<(event: GeminiWebMainEvent) => void>()
const bridge = {
  openLogin: vi.fn(),
  cancelLogin: vi.fn(async () => undefined),
  importCredentials: vi.fn(),
  clearAuth: vi.fn(async () => ({ signedIn: false as const })),
  authStatus: vi.fn(),
  listAccounts: vi.fn(async () => ['a']),
  sendMessage: vi.fn(),
  cancelRun: vi.fn(async () => undefined),
  rpc: vi.fn(),
  onEvent: (fn: (event: GeminiWebMainEvent) => void) => {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  }
}

function emitMain(event: GeminiWebMainEvent) {
  for (const fn of listeners) fn(event)
}

describe('GeminiWebAdapter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listeners.clear()
    bridge.authStatus.mockResolvedValue({ accountId: 'a', signedIn: true, handle: 'user@example.com', displayName: 'user', sessionCookieNames: ['SAPISID'] })
    vi.stubGlobal('window', { electron: { geminiWeb: bridge } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    listeners.clear()
  })

  it('connects, lists accounts, and handles interactive login lifecycle', async () => {
    const adapter = new GeminiWebAdapter()
    expect(adapter.id).toBe('gemini-web')
    expect(await adapter.connect('a')).toBe('online')
    expect(await adapter.listAccounts()).toEqual([
      { id: 'a', platformId: 'gemini-web', displayName: 'user', handle: 'user@example.com', avatarUrl: undefined }
    ])

    bridge.openLogin.mockResolvedValueOnce({ accountId: 'b', signedIn: true, handle: 'b@example.com', displayName: 'b', sessionCookieNames: [] })
    expect(await adapter.openLogin('b')).toBe('online')
    expect(adapter.getStatus('b')).toBe('online')

    emitMain({ type: 'login', accountId: 'b', signedIn: false, windowClosed: true })
    expect(adapter.getStatus('b')).toBe('offline')

    await adapter.disconnect('a')
    expect(bridge.cancelRun).toHaveBeenCalledWith('a')
    expect(adapter.getStatus('a')).toBe('offline')
  })

  it('delivers progressive deltas, thought/tool badges, media, and the final reply with one acceptance', async () => {
    const adapter = new GeminiWebAdapter()
    const events: AdapterEvent[] = []
    adapter.subscribe((e) => events.push(e))
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'activity', accountId: req.accountId, messageId: req.clientMessageId!, activityCode: 'thinking', activityText: 'Thinking…', busy: true })
        emitMain({ type: 'accepted', accountId: req.accountId, conversationId: req.conversationId, sessionId: 'c_123', messageId: req.clientMessageId! })
        emitMain({
          type: 'stream', accountId: req.accountId, conversationId: req.conversationId,
          sessionId: 'c_123', messageId: req.clientMessageId!, replyId: 'geminiweb_rc_1',
          text: 'Here is ', thought: 'Planning code', done: false
        })
        emitMain({
          type: 'stream', accountId: req.accountId, conversationId: req.conversationId,
          sessionId: 'c_123', messageId: req.clientMessageId!, replyId: 'geminiweb_rc_1',
          text: 'Here is `code`', done: true,
          tools: [{ id: 'geminiweb_thought_rc_1', name: 'Thinking', status: 'running', summary: 'Planning code' }],
          media: [{ kind: 'image', path: 'https://lh3.googleusercontent.com/img', name: 'img.png', mimeType: 'image/png' }]
        })
      })
      return { ok: true as const, sessionId: 'c_123', messageId: req.clientMessageId! }
    })

    const onAccepted = vi.fn()
    const receipt = await adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Write code', onAccepted })
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(receipt).toMatchObject({ messageId: expect.stringMatching(/^geminiweb_msg_/), sessionId: 'c_123' })
    expect(receipt.noReply).toBeUndefined()

    const deltas = events.filter((e) => e.type === 'message_delta')
    expect(deltas).toHaveLength(1)
    expect(deltas[0]).toMatchObject({
      messageId: 'geminiweb_rc_1', text: 'Here is ',
      tools: [{ id: 'geminiweb_rc_1_thought', name: 'Thinking', status: 'running', summary: 'Planning code' }]
    })
    const finals = events.filter((e) => e.type === 'message')
    expect(finals).toHaveLength(1)
    expect(finals[0]).toMatchObject({
      type: 'message',
      message: {
        id: 'geminiweb_rc_1', sessionId: 'c_123', text: 'Here is `code`',
        tools: [{ id: 'geminiweb_thought_rc_1', name: 'Thinking', status: 'completed', summary: 'Planning code' }],
        media: [{ kind: 'image', path: 'https://lh3.googleusercontent.com/img', name: 'img.png', mimeType: 'image/png' }]
      }
    })
    expect(events.at(-1)).toMatchObject({ type: 'status', accountId: 'a', status: 'online' })
    expect(adapter.getStatus('a')).toBe('online')
  })

  it('never starts a pre-aborted send and classifies post-acceptance cancellation as AbortError + no-reply', async () => {
    const adapter = new GeminiWebAdapter()
    const pre = new AbortController()
    pre.abort()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', signal: pre.signal }))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(bridge.sendMessage).not.toHaveBeenCalled()

    const controller = new AbortController()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'accepted', accountId: req.accountId, sessionId: 'c_abort', messageId: req.clientMessageId! })
      })
      return new Promise(() => undefined)
    })
    const onAccepted = vi.fn()
    const run = adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', signal: controller.signal, onAccepted })
    await vi.waitFor(() => expect(onAccepted).toHaveBeenCalledOnce())
    controller.abort()
    await expect(run).rejects.toMatchObject({ name: 'AbortError', code: 'no-reply' })
    expect(bridge.cancelRun).toHaveBeenCalledWith('a')
    expect(adapter.getStatus('a')).toBe('online')
  })

  it.each([
    [401, 'not-connected', 'error'],
    [403, 'not-connected', 'error'],
    [429, 'network', 'online'],
    [504, 'timeout', 'online']
  ] as const)('maps pre-acceptance HTTP %i to %s and account status %s', async (status, code, accountStatus) => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockResolvedValueOnce({ ok: false, status, message: `HTTP ${status}` })
    const onAccepted = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', onAccepted }))
      .rejects.toMatchObject({ code })
    expect(onAccepted).not.toHaveBeenCalled()
    expect(adapter.getStatus('a')).toBe(accountStatus)
  })

  it('classifies mid-stream failures after acceptance as no-reply so rooms do not double-send', async () => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'accepted', accountId: req.accountId, sessionId: 'c_1', messageId: req.clientMessageId! })
        emitMain({
          type: 'stream', accountId: req.accountId, sessionId: 'c_1', messageId: req.clientMessageId!,
          text: '', done: true, error: { status: 502, message: 'stream reset' }
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: 'c_1', messageId: req.clientMessageId! }
    })
    const onAccepted = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', onAccepted }))
      .rejects.toMatchObject({ code: 'no-reply' })
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(adapter.getStatus('a')).toBe('online')
  })

  it('rejects outgoing attachments explicitly in MVP instead of silently dropping them', async () => {
    const adapter = new GeminiWebAdapter()
    await expect(adapter.sendMessage({
      accountId: 'a',
      conversationId: 'bot-1',
      text: 'See image',
      attachments: [{ id: 'att1', name: 'a.png', size: 12, mimeType: 'image/png', dataBase64: 'AA==' }]
    })).rejects.toMatchObject({ code: 'unsupported' })
    expect(bridge.sendMessage).not.toHaveBeenCalled()
  })

  it('isolates concurrent turns across multiple Google accounts', async () => {
    const adapter = new GeminiWebAdapter()
    const received: string[] = []
    adapter.onMessage((m) => received.push(`${m.accountId}:${m.text}`))

    bridge.sendMessage.mockImplementation(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'accepted', accountId: req.accountId, messageId: req.clientMessageId! })
        emitMain({
          type: 'stream', accountId: req.accountId, messageId: req.clientMessageId!,
          replyId: `reply_${req.accountId}`, text: `reply-for-${req.accountId}`, done: true
        })
      })
      return { ok: true as const, sessionId: `c_${req.accountId}`, messageId: req.clientMessageId! }
    })

    await Promise.all([
      adapter.sendMessage({ accountId: 'a', conversationId: 'bot-a', text: 'one' }),
      adapter.sendMessage({ accountId: 'b', conversationId: 'bot-b', text: 'two' })
    ])
    expect(received).toEqual(expect.arrayContaining(['a:reply-for-a', 'b:reply-for-b']))
    expect(received).toHaveLength(2)
  })

  it.each([401, 403])('does not fire onAccepted on pre-acceptance stream HTTP %i and flips account to error', async (status) => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({
          type: 'stream', accountId: req.accountId, messageId: req.clientMessageId!,
          text: '', done: true,
          error: { status, message: `Gemini Web RPC hNvQHb returned no payload (HTTP ${status})` }
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: '', messageId: req.clientMessageId! }
    })
    const onAccepted = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', onAccepted }))
      .rejects.toMatchObject({ code: 'not-connected' })
    expect(onAccepted).not.toHaveBeenCalled()
    expect(adapter.getStatus('a')).toBe('error')
  })

  it('treats Stop-before-acceptance (499) as pre-acceptance AbortError without firing onAccepted or no-reply', async () => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({
          type: 'stream', accountId: req.accountId, messageId: req.clientMessageId!,
          text: '', done: true, error: { status: 499, message: 'Gemini Web turn cancelled' }
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: '', messageId: req.clientMessageId! }
    })
    const onAccepted = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', onAccepted }))
      .rejects.toMatchObject({ name: 'AbortError', code: 'network' })
    expect(onAccepted).not.toHaveBeenCalled()
  })

  it('still classifies 499 after acceptance as no-reply with a single onAccepted', async () => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'accepted', accountId: req.accountId, sessionId: 'c_1', messageId: req.clientMessageId! })
        emitMain({
          type: 'stream', accountId: req.accountId, sessionId: 'c_1', messageId: req.clientMessageId!,
          text: '', done: true, error: { status: 499, message: 'Gemini Web turn cancelled' }
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: 'c_1', messageId: req.clientMessageId! }
    })
    const onAccepted = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', onAccepted }))
      .rejects.toMatchObject({ name: 'AbortError', code: 'no-reply' })
    expect(onAccepted).toHaveBeenCalledOnce()
  })
})
