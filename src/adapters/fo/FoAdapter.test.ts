import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FoAdapter } from './FoAdapter'
import { AdapterError, type AdapterEvent } from '../types'

type FoBridgeMock = {
  authStatus: ReturnType<typeof vi.fn>
  listAccounts: ReturnType<typeof vi.fn>
  configure: ReturnType<typeof vi.fn>
  clearAuth: ReturnType<typeof vi.fn>
  ask: ReturnType<typeof vi.fn>
  reply: ReturnType<typeof vi.fn>
  listConversations: ReturnType<typeof vi.fn>
  getConversation: ReturnType<typeof vi.fn>
}

describe('FoAdapter', () => {
  const originalWindow = (globalThis as { window?: unknown }).window
  let bridge: FoBridgeMock

  beforeEach(() => {
    bridge = {
      authStatus: vi.fn(),
      listAccounts: vi.fn(),
      configure: vi.fn(),
      clearAuth: vi.fn(),
      ask: vi.fn(),
      reply: vi.fn(),
      listConversations: vi.fn(),
      getConversation: vi.fn()
    }
    ;(globalThis as { window?: unknown }).window = { electron: { fo: bridge } }
  })

  afterEach(() => {
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = originalWindow
  })

  it('lists signed-in accounts and prunes cleared ones', async () => {
    const adapter = new FoAdapter()
    bridge.listAccounts
      .mockResolvedValueOnce([{ accountId: 'acc_a', signedIn: true, displayName: 'Fo' }])
      .mockResolvedValueOnce([])
    expect((await adapter.listAccounts()).map((a) => a.id)).toEqual(['acc_a'])
    expect(await adapter.listAccounts()).toEqual([])
  })

  it('polls get_fo_reply while working and emits the final reply once', async () => {
    const adapter = new FoAdapter()
    const events: AdapterEvent[] = []
    adapter.subscribe((event) => events.push(event))
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1', reply: 'Calling…' })
    bridge.reply
      .mockResolvedValueOnce({ ok: true, status: 'working', conversationId: 'c1', reply: 'Still calling…' })
      .mockResolvedValueOnce({ ok: true, status: 'complete', conversationId: 'c1', reply: 'Booked for Tuesday' })

    const receipt = await adapter.sendMessage({
      conversationId: 'bot-1',
      accountId: 'acc_a',
      text: 'Book a dentist'
    })

    expect(receipt.sessionId).toBe('c1')
    expect(receipt.noReply).toBe(false)
    expect(bridge.ask).toHaveBeenCalledTimes(1)
    expect(bridge.reply).toHaveBeenCalledTimes(2)
    expect(bridge.reply).toHaveBeenCalledWith({
      accountId: 'acc_a',
      conversationId: 'c1',
      waitSeconds: 40
    })
    const messages = events.filter((e) => e.type === 'message')
    expect(messages).toHaveLength(1)
    expect(messages[0].type === 'message' && messages[0].message.text).toBe('Booked for Tuesday')
    // Follow-ups continue the remembered Fo conversation.
    bridge.ask.mockResolvedValue({ ok: true, status: 'complete', conversationId: 'c1', reply: 'Done' })
    await adapter.sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', sessionId: 'c1', text: 'Thanks' })
    expect(bridge.ask).toHaveBeenLastCalledWith({
      accountId: 'acc_a',
      text: 'Thanks',
      conversationId: 'c1',
      newConversation: false
    })
  })

  it.each(['ask', 'reply'] as const)('stops waiting during %s and ignores its eventual response', async (stage) => {
    const adapter = new FoAdapter()
    const controller = new AbortController()
    const events: AdapterEvent[] = []
    adapter.subscribe((event) => events.push(event))
    let markCalled!: () => void
    const called = new Promise<void>((resolve) => { markCalled = resolve })
    type MockFoReply = { ok: boolean; status: string; conversationId: string; reply: string }
    let complete!: (value: MockFoReply) => void
    const pending = new Promise<MockFoReply>((resolve) => { complete = resolve })
    if (stage === 'reply') {
      bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1' })
    }
    bridge[stage].mockImplementation(() => {
      markCalled()
      return pending
    })
    const accepted = vi.fn()
    const delivery = adapter.sendMessage({
      conversationId: 'bot-1', accountId: 'acc_a', text: 'Hello',
      signal: controller.signal, onAccepted: accepted
    })
    await called
    controller.abort()
    await expect(delivery).rejects.toMatchObject({ name: 'AbortError' })
    complete({ ok: true, status: 'complete', conversationId: 'c1', reply: 'Late' })
    await pending
    expect(events.some((e) => e.type === 'message')).toBe(false)
    expect(accepted).toHaveBeenCalledTimes(stage === 'ask' ? 0 : 1)
    if (stage === 'reply') expect(adapter.getStatus('acc_a')).toBe('online')
  })

  it('surfaces a failed turn as no-reply, not as unsent', async () => {
    const adapter = new FoAdapter()
    bridge.ask.mockResolvedValue({ ok: true, status: 'failed', conversationId: 'c1', reply: 'No openings' })
    await expect(
      adapter.sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', text: 'Book' })
    ).rejects.toMatchObject({ code: 'no-reply' })
  })

  it('maps a rejected key to not-connected', async () => {
    const adapter = new FoAdapter()
    bridge.ask.mockResolvedValue({ ok: false, status: 401, message: 'Fo rejected the API key' })
    const error = await adapter
      .sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', text: 'Hi' })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AdapterError)
    expect((error as AdapterError).code).toBe('not-connected')
  })
})
