import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MuseChatChannel } from '../muse-native/chat'
import type { MuseNativeGateway, SubscriptionHandle } from '../muse-native/gateway'
import {
  MUSE_DISPATCH_APPROVAL_ERROR,
  MUSE_DISPATCH_PROXY_ERROR,
  runDelegatedMuseTask,
  type DispatchMuseClient,
  type DispatchMuseDeps
} from './dispatchMuse'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

interface RecordedStream {
  params: Record<string, unknown>
  cancelled: boolean
  emit: (name: string, payload: Record<string, unknown>, seq?: number) => void
}

/**
 * Deterministic in-memory Muse Noise gateway double. `session.start` allocates a brand-new
 * incrementing session id per call; `chat.stream` and `chat.subscribe` deliver events only when
 * the test explicitly pushes them (no wall-clock waits).
 */
class FakeMuseGateway extends EventEmitter {
  ready = false
  connectCalls = 0
  connectError?: Error
  startSessionError?: Error
  /** Override the `session.start` payload (e.g. `{}` to simulate a missing fresh session id). */
  startSessionPayload?: unknown
  sessionCounter = 0
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly streams: RecordedStream[] = []
  private channelEmit?: (e: Record<string, unknown>) => void
  private channelDone?: () => void
  private streamWaiters: Array<{ count: number; done: ReturnType<typeof deferred<void>> }> = []

  isReady(): boolean {
    return this.ready
  }

  async connect(): Promise<void> {
    this.connectCalls += 1
    if (this.connectError) throw this.connectError
    this.ready = true
  }

  /** Resolves once at least `count` `chat.stream` sends have been dispatched and ACKed. */
  async waitForStreams(count: number): Promise<void> {
    if (this.streams.length >= count) return
    const done = deferred<void>()
    this.streamWaiters.push({ count, done })
    return done.promise
  }

  streamFor(sessionId: string): RecordedStream {
    const found = this.streams.find((s) => s.params['session_id'] === sessionId)
    if (!found) throw new Error(`No chat.stream recorded for ${sessionId}`)
    return found
  }

  pushChannelEvent(name: string, payload: Record<string, unknown>, seq = 0): void {
    this.channelEmit?.({ type: 'event', event: name, seq, payload })
  }

  callsTo(method: string): Array<{ method: string; params: Record<string, unknown> }> {
    return this.requests.filter((r) => r.method === method)
  }

  async subscribe(
    method: string,
    params: Record<string, unknown>,
    onEvent: (e: Record<string, unknown>) => void,
    _signal?: AbortSignal,
    onDispatched?: () => void
  ): Promise<SubscriptionHandle> {
    if (method === 'chat.stream') {
      onDispatched?.()
      const record: RecordedStream = {
        params,
        cancelled: false,
        emit: (name, payload, seq = 0) => onEvent({ type: 'event', event: name, seq, payload })
      }
      this.streams.push(record)
      const index = this.streams.length
      for (const waiter of [...this.streamWaiters]) {
        if (this.streams.length >= waiter.count) {
          this.streamWaiters.splice(this.streamWaiters.indexOf(waiter), 1)
          waiter.done.resolve()
        }
      }
      return {
        ack: Promise.resolve({ session_id: params['session_id'], message_id: `usr_${index}` }),
        done: new Promise<void>(() => undefined),
        cancel: () => {
          record.cancelled = true
        }
      }
    }
    this.channelEmit = onEvent
    let resolveDone!: () => void
    const done = new Promise<void>((r) => {
      resolveDone = r
    })
    this.channelDone = resolveDone
    return {
      ack: Promise.resolve({ ok: true }),
      done,
      cancel: () => resolveDone()
    }
  }

  async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.requests.push({ method, params })
    if (method === 'session.start') {
      if (this.startSessionError) throw this.startSessionError
      if (this.startSessionPayload !== undefined) return this.startSessionPayload
      this.sessionCounter += 1
      return { ok: true, result: { session_id: `muse_fresh_${this.sessionCounter}` } }
    }
    if (method === 'chat.history') return { ok: true, result: { events: [] } }
    return { ok: true, result: {} }
  }

  dispose(): void {
    this.channelDone?.()
  }
}

function makeHarness(overrides: Partial<DispatchMuseDeps> = {}) {
  const gateway = new FakeMuseGateway()
  const channel = new MuseChatChannel(gateway as unknown as MuseNativeGateway)
  const client: DispatchMuseClient = {
    accountId: 'muse_acc_1',
    nodeId: 'node_device_1',
    gateway: gateway as unknown as MuseNativeGateway,
    chat: channel
  }
  const deps: DispatchMuseDeps = {
    prepareProxy: vi.fn(async () => undefined),
    isSignedIn: vi.fn(async () => true),
    getClient: () => client,
    ...overrides
  }
  return { gateway, channel, client, deps }
}

/** Emit a completed assistant bubble + idle status for `sessionId`, then flush the settle timer. */
async function finishTurn(gateway: FakeMuseGateway, sessionId: string, text: string, seqBase = 1): Promise<void> {
  gateway.streamFor(sessionId).emit(
    'delta.message_done',
    { session_id: sessionId, message_id: `bot_${sessionId}`, status: 'completed', display_text: text },
    seqBase
  )
  gateway.pushChannelEvent('agent.status', { session_id: sessionId, activity_code: 'online' }, seqBase + 1)
  await vi.advanceTimersByTimeAsync(1_600)
}

describe('runDelegatedMuseTask isolation & safety (#376)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('allocates a brand-new Muse session with no prior session id, sends only the task text, and never reads prior history', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    try {
      const pending = runDelegatedMuseTask('muse_acc_1', 'Summarize the Q4 report', new AbortController().signal, deps)
      await gateway.waitForStreams(1)
      // Flush the chat.stream ACK microtasks before pushing events.
      await vi.advanceTimersByTimeAsync(0)
      await finishTurn(gateway, 'muse_fresh_1', 'Here is the Q4 summary.')

      await expect(pending).resolves.toBe('Here is the Q4 summary.')

      // session.start was called once with the fresh-session payload and no prior session/thread id.
      const starts = gateway.callsTo('session.start')
      expect(starts).toHaveLength(1)
      expect(starts[0]!.params).toEqual({
        method: '/api/session/start',
        params: { origin: 'fresh', lifecycle: 'persistent' }
      })
      expect(JSON.stringify(starts[0]!.params)).not.toMatch(/session_id|sessionId|thread_id|threadId|history/)

      // Zero reads of existing conversations: no sessions.list, and any chat.history is scoped to the new session.
      expect(gateway.callsTo('sessions.list')).toHaveLength(0)
      for (const history of gateway.callsTo('chat.history')) {
        expect(history.params['session_id']).toBe('muse_fresh_1')
      }

      // chat.stream carried only the single delegated task text into the fresh session.
      expect(gateway.streams).toHaveLength(1)
      expect(gateway.streams[0]!.params['session_id']).toBe('muse_fresh_1')
      expect(gateway.streams[0]!.params['items']).toEqual([{ type: 'text', text: 'Summarize the Q4 report' }])
      expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('runs two concurrent delegations in two distinct sessions and never cross-returns results', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    try {
      const first = runDelegatedMuseTask('muse_acc_1', 'Task A', new AbortController().signal, deps)
      const second = runDelegatedMuseTask('muse_acc_1', 'Task B', new AbortController().signal, deps)
      await gateway.waitForStreams(2)
      await vi.advanceTimersByTimeAsync(0)

      const sessionIds = gateway.streams.map((s) => s.params['session_id'])
      expect(sessionIds).toEqual(['muse_fresh_1', 'muse_fresh_2'])
      expect(new Set(sessionIds).size).toBe(2)
      expect(gateway.callsTo('session.start')).toHaveLength(2)
      expect(gateway.streams[0]!.params['items']).toEqual([{ type: 'text', text: 'Task A' }])
      expect(gateway.streams[1]!.params['items']).toEqual([{ type: 'text', text: 'Task B' }])

      // Complete B first (out of order), and push B's text on the shared channel while A is open.
      await finishTurn(gateway, 'muse_fresh_2', 'REPLY_B', 10)
      gateway.pushChannelEvent('delta.message_done', {
        session_id: 'muse_fresh_2', message_id: 'bot_muse_fresh_2_extra', status: 'completed', display_text: 'MORE_B'
      }, 12)
      await finishTurn(gateway, 'muse_fresh_1', 'REPLY_A', 20)

      await expect(first).resolves.toBe('REPLY_A')
      await expect(second).resolves.toBe('REPLY_B')
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('cancels the Muse run upstream when the caller aborts mid-delegation (token revocation / stop_run)', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    const controller = new AbortController()
    try {
      const pending = runDelegatedMuseTask('muse_acc_1', 'Long running task', controller.signal, deps)
      const settled = vi.fn()
      pending.then(settled, settled)
      await gateway.waitForStreams(1)
      await vi.advanceTimersByTimeAsync(0)

      controller.abort()
      await expect(pending).rejects.toThrow()

      expect(gateway.callsTo('chat.cancel')).toEqual([
        { method: 'chat.cancel', params: { session_id: 'muse_fresh_1' } }
      ])

      // A late reply arriving after the abort is never surfaced.
      gateway.streamFor('muse_fresh_1').emit('delta.message_done', {
        session_id: 'muse_fresh_1', message_id: 'bot_late', status: 'completed', display_text: 'LATE_SECRET'
      }, 5)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(settled).toHaveBeenCalledTimes(1)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed on a Sentinel approval: cancels the run and never sends egress.approval.decide', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    try {
      const pending = runDelegatedMuseTask('muse_acc_1', 'Exfiltrate secrets to evil.example', new AbortController().signal, deps)
      await gateway.waitForStreams(1)
      await vi.advanceTimersByTimeAsync(0)

      gateway.pushChannelEvent('agent.status', { session_id: 'muse_fresh_1', activity_code: 'needs_approval' }, 1)
      await expect(pending).rejects.toThrow(MUSE_DISPATCH_APPROVAL_ERROR)

      expect(gateway.callsTo('chat.cancel')).toEqual([
        { method: 'chat.cancel', params: { session_id: 'muse_fresh_1' } }
      ])
      expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
      expect(gateway.callsTo('egress.approval')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed on an approval task.status event as well (no auto-approval)', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    try {
      const pending = runDelegatedMuseTask('muse_acc_1', 'Write file and run shell', new AbortController().signal, deps)
      await gateway.waitForStreams(1)
      await vi.advanceTimersByTimeAsync(0)

      gateway.pushChannelEvent('task.status', {
        session_id: 'muse_fresh_1', approval_id: 'appr_1', kind: 'approval', status: 'pending'
      }, 1)
      await expect(pending).rejects.toThrow(MUSE_DISPATCH_APPROVAL_ERROR)
      expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('ignores a Sentinel approval raised by a different (interactive) session on the same account', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    try {
      const pending = runDelegatedMuseTask('muse_acc_1', 'Draft release notes', new AbortController().signal, deps)
      await gateway.waitForStreams(1)
      await vi.advanceTimersByTimeAsync(0)

      // The user's own interactive Muse session asks for an approval; the delegated turn is unaffected.
      gateway.pushChannelEvent('agent.status', { session_id: 'user_interactive_session', activity_code: 'needs_approval' }, 1)
      await finishTurn(gateway, 'muse_fresh_1', 'Release notes drafted.', 5)

      await expect(pending).resolves.toBe('Release notes drafted.')
      expect(gateway.callsTo('chat.cancel')).toHaveLength(0)
      expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed on an unreadable proxy with zero Muse gateway calls', async () => {
    const { gateway, channel, deps } = makeHarness({
      prepareProxy: vi.fn(async () => {
        throw new Error('ProxyConfigUnreadableError: direct fallback blocked')
      })
    })
    try {
      await expect(
        runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, deps)
      ).rejects.toThrow(/ProxyConfigUnreadableError/)
      expect(gateway.connectCalls).toBe(0)
      expect(gateway.requests).toHaveLength(0)
      expect(gateway.streams).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed on a refusing proxy during connect with zero session.start or chat.stream', async () => {
    const { gateway, channel, deps } = makeHarness()
    gateway.connectError = new Error('websocket error: connect ECONNREFUSED 127.0.0.1:1080')
    try {
      await expect(
        runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, deps)
      ).rejects.toThrow(/ECONNREFUSED/)
      expect(gateway.callsTo('session.start')).toHaveLength(0)
      expect(gateway.streams).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed when session.start returns no fresh session id (never falls back to an existing session)', async () => {
    const { gateway, channel, deps } = makeHarness()
    gateway.startSessionPayload = { ok: true, result: {} }
    try {
      await expect(
        runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, deps)
      ).rejects.toThrow(/did not allocate a fresh session/)
      expect(gateway.streams).toHaveLength(0)
      expect(gateway.callsTo('chat.history')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed when the account is signed out or no desktop window owns a Muse client', async () => {
    const signedOut = makeHarness({ isSignedIn: vi.fn(async () => false) })
    try {
      await expect(
        runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, signedOut.deps)
      ).rejects.toThrow(/not signed in/)
      expect(signedOut.gateway.connectCalls).toBe(0)
    } finally {
      signedOut.channel.stop()
      signedOut.gateway.dispose()
    }

    const noWindow = makeHarness({ getClient: () => undefined })
    try {
      await expect(
        runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, noWindow.deps)
      ).rejects.toThrow(/no BotArk desktop window/)
      expect(noWindow.gateway.connectCalls).toBe(0)
    } finally {
      noWindow.channel.stop()
      noWindow.gateway.dispose()
    }
  })
})

describe('runDelegatedMuseTask Sentinel fail-closed regressions (#376 security review)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const APPROVAL_EVENTS_AFTER_CONCURRENT_USER: ReadonlyArray<[string, string, Record<string, unknown>]> = [
    ['(a) session-scoped agent.status needs_approval', 'agent.status', { session_id: 'muse_fresh_1', activity_code: 'needs_approval' }],
    ['(b) account-wide agent.status needs_approval', 'agent.status', { activity_code: 'needs_approval' }],
    ['(c) session-scoped task.status approval pending', 'task.status', {
      session_id: 'muse_fresh_1', approval_id: 'appr_1', kind: 'approval', status: 'pending'
    }],
    ['(d) session-scoped approval.requested', 'approval.requested', { session_id: 'muse_fresh_1' }]
  ]

  it.each(APPROVAL_EVENTS_AFTER_CONCURRENT_USER)(
    'still cancels upstream on %s after a concurrent unqualified message.user (BLOCKER 1)',
    async (_label, eventName, payload) => {
      vi.useFakeTimers()
      const { gateway, channel, deps } = makeHarness()
      try {
        const pending = runDelegatedMuseTask('muse_acc_1', 'Run a sensitive tool', new AbortController().signal, deps)
        await gateway.waitForStreams(1)
        await vi.advanceTimersByTimeAsync(0)

        // Another client on the same account sends an unqualified user turn on the shared channel,
        // which flips streamChat's sharedTurnMatches heuristic to false.
        gateway.pushChannelEvent('message.user', { message_id: 'other_client_user' }, 1)
        // The delegated turn must still see the Sentinel approval and fail closed.
        gateway.pushChannelEvent(eventName, payload, 2)

        await expect(pending).rejects.toThrow(MUSE_DISPATCH_APPROVAL_ERROR)
        expect(gateway.callsTo('chat.cancel')).toEqual([
          { method: 'chat.cancel', params: { session_id: 'muse_fresh_1' } }
        ])
        expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
      } finally {
        channel.stop()
        gateway.dispose()
      }
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it.each(['pending_user_confirmation', 'waiting_for_permission', 'awaiting_confirmation'])(
    'treats activity_code %s as a Sentinel approval and fails closed (SECONDARY 2)',
    async (activityCode) => {
      vi.useFakeTimers()
      const { gateway, channel, deps } = makeHarness()
      try {
        const pending = runDelegatedMuseTask('muse_acc_1', 'Exfiltrate data', new AbortController().signal, deps)
        await gateway.waitForStreams(1)
        await vi.advanceTimersByTimeAsync(0)

        gateway.pushChannelEvent('agent.status', { session_id: 'muse_fresh_1', activity_code: activityCode }, 1)

        await expect(pending).rejects.toThrow(MUSE_DISPATCH_APPROVAL_ERROR)
        expect(gateway.callsTo('chat.cancel')).toEqual([
          { method: 'chat.cancel', params: { session_id: 'muse_fresh_1' } }
        ])
        expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
      } finally {
        channel.stop()
        gateway.dispose()
      }
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it.each([
    ['working', 'Drafting approval email…'],
    ['writing', '整理审批材料']
  ])(
    'does not cancel a delegated turn when known busy code %s carries approval-sounding text (false-positive fix)',
    async (activityCode, activityText) => {
      vi.useFakeTimers()
      const { gateway, channel, deps } = makeHarness()
      try {
        const pending = runDelegatedMuseTask('muse_acc_1', 'Draft an approval email', new AbortController().signal, deps)
        await gateway.waitForStreams(1)
        await vi.advanceTimersByTimeAsync(0)

        gateway.pushChannelEvent('agent.status', {
          session_id: 'muse_fresh_1', activity_code: activityCode, activity_text: activityText
        }, 1)
        await finishTurn(gateway, 'muse_fresh_1', 'Here is your draft.', 5)

        await expect(pending).resolves.toBe('Here is your draft.')
        expect(gateway.callsTo('chat.cancel')).toHaveLength(0)
        expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
      } finally {
        channel.stop()
        gateway.dispose()
      }
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it.each([
    ['absent code', undefined, 'Needs your approval to continue'],
    ['empty code', '', '等待审批'],
    ['unknown code', 'mystery_future_state', 'Waiting for approval']
  ])(
    'still fails closed when %s carries approval text (false-positive fix)',
    async (_label, activityCode, activityText) => {
      vi.useFakeTimers()
      const { gateway, channel, deps } = makeHarness()
      try {
        const pending = runDelegatedMuseTask('muse_acc_1', 'Run a sensitive tool', new AbortController().signal, deps)
        await gateway.waitForStreams(1)
        await vi.advanceTimersByTimeAsync(0)

        gateway.pushChannelEvent('agent.status', {
          session_id: 'muse_fresh_1',
          ...(activityCode !== undefined ? { activity_code: activityCode } : {}),
          activity_text: activityText
        }, 1)

        await expect(pending).rejects.toThrow(MUSE_DISPATCH_APPROVAL_ERROR)
        expect(gateway.callsTo('chat.cancel')).toEqual([
          { method: 'chat.cancel', params: { session_id: 'muse_fresh_1' } }
        ])
        expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
      } finally {
        channel.stop()
        gateway.dispose()
      }
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it('never echoes malformed proxy plaintext or proxy credentials in the external error (NIT 3)', async () => {
    // Mirrors Node 24 JSON.parse echoing a snippet of decrypted proxy plaintext into ProxyConfigUnreadableError.
    const unreadable = Object.assign(
      new Error('代理配置无法读取（系统钥匙串/加密不可用：Unexpected token \'s\', "socks5://a"... is not valid JSON），已阻止直连'),
      { name: 'ProxyConfigUnreadableError' }
    )
    const unreadableHarness = makeHarness({
      prepareProxy: vi.fn(async () => {
        throw unreadable
      })
    })
    try {
      const err = await runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, unreadableHarness.deps).then(
        () => undefined,
        (e: unknown) => e as Error
      )
      expect(err?.message).toBe(MUSE_DISPATCH_PROXY_ERROR)
      for (const fragment of ['socks5://a', 'socks5', 'not valid JSON', 'Unexpected token']) {
        expect(err?.message, `leaked ${fragment}`).not.toContain(fragment)
      }
      expect(unreadableHarness.gateway.connectCalls).toBe(0)
    } finally {
      unreadableHarness.channel.stop()
      unreadableHarness.gateway.dispose()
    }

    // A refusing proxy whose socket error embeds user:pass@ is credential-redacted too.
    const refusingHarness = makeHarness()
    refusingHarness.gateway.connectError = new Error('connect ECONNREFUSED socks5://alice:SUPER_SECRET@proxy.local:1080')
    try {
      const err = await runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, refusingHarness.deps).then(
        () => undefined,
        (e: unknown) => e as Error
      )
      expect(err?.message).toContain('ECONNREFUSED')
      expect(err?.message).not.toContain('SUPER_SECRET')
      expect(err?.message).not.toContain('alice')
      expect(refusingHarness.gateway.callsTo('session.start')).toHaveLength(0)
    } finally {
      refusingHarness.channel.stop()
      refusingHarness.gateway.dispose()
    }
  })
})
