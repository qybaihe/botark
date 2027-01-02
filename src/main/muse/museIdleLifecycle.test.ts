import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { WebContentsViewManager } from '../webContentsViewManager'
import { MUSE_HOOK_SCRIPT } from './hookScript'
import { MUSE_IDLE_MS } from './museBackgroundOnline'
import { MuseSessionManager, museReconnectDelayMs } from './museSessionManager'
import { MUSE_WORKSPACE_DOWNLOAD } from '../muse-native/fs'

const mocks = vi.hoisted(() => ({
  applyProxy: vi.fn(),
  getCookies: vi.fn(),
  removeCookie: vi.fn(),
  fetch: vi.fn(),
  partition: vi.fn(),
  getPath: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: mocks.getPath },
  BrowserWindow: vi.fn(),
  Notification: { isSupported: () => false },
  session: { fromPartition: mocks.partition },
  shell: {}
}))
vi.mock('./accountProxy', () => ({
  applyProxyToPartition: mocks.applyProxy,
  createProxyAgent: vi.fn(),
  releaseProxyPoolAccount: vi.fn()
}))
vi.mock('../webContentsViewManager', () => ({
  partitionForAccount: (id: string) => `persist:${id}`,
  webViewId: (botId: string, accountId: string) => `${botId}::${accountId}`,
  WebContentsViewManager: vi.fn()
}))
vi.mock('../googleOAuthUaGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../googleOAuthUaGuard')>()),
  installGoogleOAuthHeaderGuard: vi.fn()
}))

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function hatch(value: string) {
  return { name: 'hatch_sess', value, domain: 'muse.ai', path: '/', secure: true }
}

type MockFn = Mock<(...args: any[]) => any>

interface FakeGateway {
  isReady: MockFn
  connect: MockFn
  request: MockFn
  requestBinary: MockFn
  subscribe: MockFn
  on: MockFn
  close: MockFn
}

interface SessionInternals {
  lastUseAt?: number
  nextConnectAt?: number
  connectFailures?: number
  status: { ready: boolean; phase?: string }
}

interface ManagerInternals {
  native: {
    get: ReturnType<typeof vi.fn>
    peek: ReturnType<typeof vi.fn>
    dispose: ReturnType<typeof vi.fn>
  }
  sessions: Map<string, SessionInternals>
  generations: Map<string, { gatewayOps?: number; controller: AbortController }>
  pendingTouch: Set<string>
  ensureSubscription: (accountId: string, method: string, onEvent: () => Promise<unknown>) => void
}

function fakeGateway(initialReady: boolean): FakeGateway {
  let ready = initialReady
  return {
    isReady: vi.fn(() => ready),
    connect: vi.fn(async () => undefined),
    request: vi.fn(async () => ({ pending: [] })),
    requestBinary: vi.fn(async () => ({
      status: 200, contentType: 'text/plain', body: Buffer.from('hello'), contentLength: 5, truncated: false
    })),
    subscribe: vi.fn(async () => ({ cancel: vi.fn(), ack: Promise.resolve({}), done: new Promise<void>(() => undefined) })),
    on: vi.fn(),
    close: vi.fn(() => { ready = false })
  }
}

describe('MuseSessionManager connect-on-demand lifecycle', () => {
  let manager: MuseSessionManager
  let internals: ManagerInternals
  let execute: ReturnType<typeof vi.fn>
  let userDataDir: string

  const installFakeNative = (gateway: FakeGateway) => {
    const client = {
      accountId: 'acc',
      nodeId: 'node-1',
      gateway,
      chat: { on: vi.fn(), off: vi.fn(), ensure: vi.fn().mockResolvedValue(undefined), stop: vi.fn() }
    }
    let current: typeof client | undefined = client
    internals.native.get.mockImplementation(() => (current ??= client))
    internals.native.peek.mockImplementation(() => current)
    internals.native.dispose.mockImplementation(() => {
      if (!current) return
      current = undefined
      gateway.close()
    })
    return client
  }

  const persistedBackgroundOnline = (): string[] => {
    const raw = JSON.parse(readFileSync(join(userDataDir, 'muse-background-online.json'), 'utf8')) as { accounts: string[] }
    return raw.accounts
  }

  beforeEach(() => {
    vi.resetAllMocks()
    userDataDir = mkdtempSync(join(tmpdir(), 'botark-muse-idle-'))
    mocks.getPath.mockReturnValue(userDataDir)
    mocks.applyProxy.mockResolvedValue(undefined)
    mocks.getCookies.mockResolvedValue([hatch('signed-in')])
    mocks.fetch.mockImplementation(async () => Response.json({ ok: true, outcome: 'validated', viewer_id: 'viewer-1' }))
    const cookies = Object.assign(new EventEmitter(), { get: mocks.getCookies, remove: mocks.removeCookie })
    mocks.partition.mockReturnValue({ cookies, fetch: mocks.fetch, getUserAgent: () => 'Chrome/136.0' })
    execute = vi.fn().mockResolvedValue({ ready: true, hook: 'none' })
    const view = { webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false, getURL: () => 'https://muse.ai', setWindowOpenHandler: vi.fn(), executeJavaScript: execute
    }) }
    manager = new MuseSessionManager(
      { isDestroyed: () => true } as unknown as BrowserWindow,
      {
        getView: () => view,
        create: vi.fn(({ botId, accountId }) => ({ viewId: `${botId}::${accountId}` })),
        destroy: vi.fn(), destroyAccountViews: vi.fn(), clearPartition: vi.fn().mockResolvedValue(undefined), setPinned: vi.fn()
      } as unknown as WebContentsViewManager
    )
    internals = manager as unknown as ManagerInternals
    internals.native = { get: vi.fn(), peek: vi.fn(), dispose: vi.fn() }
  })

  afterEach(() => {
    manager.destroyAll()
    vi.useRealTimers()
    vi.unstubAllEnvs()
    rmSync(userDataDir, { recursive: true, force: true })
  })

  it('B1: keeps a chat.stream turn alive when it starts while refreshSession is parked in installHook', async () => {
    const gw = fakeGateway(true)
    installFakeNative(gw)
    await manager.ensure('bot', 'acc', { show: true })
    expect(manager.getStatus('acc')).toMatchObject({ ready: true, phase: 'ready' })

    // Idle window elapsed before the 12s tick snapshots `wanted = false`.
    internals.sessions.get('acc')!.lastUseAt = undefined

    const hookEntered = deferred()
    const hookGate = deferred()
    execute.mockImplementation(async (script: string) => {
      if (script === MUSE_HOOK_SCRIPT) {
        hookEntered.resolve()
        await hookGate.promise
      }
      return { ready: true, hook: 'none' }
    })

    const refreshing = manager.refreshSession('acc')
    await hookEntered.promise

    // A turn starts while refreshSession awaits installHook and parks in gateway.connect().
    const turnConnectEntered = deferred()
    const turnConnectGate = deferred()
    gw.connect.mockImplementationOnce(async () => {
      turnConnectEntered.resolve()
      await turnConnectGate.promise
    })
    const turn = manager.rpc('acc', 'chat.stream', { items: [{ type: 'text', text: 'hi' }] }, 'bot', 'send-1')
    const turnOutcome = turn.then(() => 'resolved', (error: unknown) => error)
    await turnConnectEntered.promise

    hookGate.resolve()
    await refreshing

    expect(internals.native.dispose).not.toHaveBeenCalled()
    expect(gw.close).not.toHaveBeenCalled()
    expect(manager.getStatus('acc')).toMatchObject({ ready: true, phase: 'ready' })

    await manager.rpc('acc', 'chat.stop_turn', undefined, undefined, 'send-1')
    expect(await turnOutcome).toMatchObject({ name: 'AbortError' })
    turnConnectGate.resolve()
  })

  it('B1: still disconnects an unused account once the tick finishes', async () => {
    const gw = fakeGateway(true)
    installFakeNative(gw)
    await manager.ensure('bot', 'acc', { show: true })
    internals.sessions.get('acc')!.lastUseAt = undefined

    await manager.refreshSession('acc')

    expect(internals.native.dispose).toHaveBeenCalledTimes(1)
    expect(gw.close).toHaveBeenCalledTimes(1)
    expect(manager.getStatus('acc')).toMatchObject({ ready: false, phase: 'idle' })
  })

  it('keeps a shared native client alive for all overlapping external operations and refreshes idle grace on release', async () => {
    vi.useFakeTimers()
    const gw = fakeGateway(true)
    const client = installFakeNative(gw)
    await manager.ensure('bot', 'acc', { show: true })
    const timersAfterEnsure = vi.getTimerCount()
    const session = internals.sessions.get('acc')!
    const first = manager.acquireNativeClient('acc')
    const second = manager.acquireNativeClient('acc')
    expect(first.gateway).toBe(second.gateway)
    expect(internals.generations.get('acc')?.gatewayOps).toBe(2)

    // A long delegated operation outlives MUSE_IDLE_MS while both leases are open.
    await vi.advanceTimersByTimeAsync(MUSE_IDLE_MS + 12_000)
    await manager.refreshSession('acc')
    expect(gw.close).not.toHaveBeenCalled()

    const firstReleasedAt = Date.now()
    first.release()
    first.release()
    expect(session.lastUseAt).toBe(firstReleasedAt)
    expect(internals.generations.get('acc')?.gatewayOps).toBe(1)
    await manager.refreshSession('acc')
    expect(gw.close).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(12_000)
    const secondReleasedAt = Date.now()
    second.release()
    expect(internals.generations.get('acc')?.gatewayOps).toBe(0)
    expect(session.lastUseAt).toBe(secondReleasedAt)

    // Post-release grace: the immediate 12s poll tick must not idle a just-released account.
    await manager.refreshSession('acc')
    expect(gw.close).not.toHaveBeenCalled()
    expect(manager.getStatus('acc')).toMatchObject({ ready: true, phase: 'ready' })

    await vi.advanceTimersByTimeAsync(MUSE_IDLE_MS - 12_000)
    await manager.refreshSession('acc')
    expect(gw.close).not.toHaveBeenCalled()

    // Once MUSE_IDLE_MS elapses after release with no further activity, idle disconnect runs normally.
    await vi.advanceTimersByTimeAsync(12_000)
    await manager.refreshSession('acc')
    expect(gw.close).toHaveBeenCalledTimes(1)
    expect(manager.getStatus('acc')).toMatchObject({ ready: false, phase: 'idle' })
    expect(client.chat.off).toHaveBeenCalledWith('event', expect.any(Function))
    expect(client.chat.off).toHaveBeenCalledWith('resumed', expect.any(Function))
    expect(vi.getTimerCount()).toBe(timersAfterEnsure)

    manager.destroyAccount('acc')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('releases the shared native client lease if acquisition fails', () => {
    internals.native.get.mockImplementation(() => { throw new Error('setup failed') })
    expect(() => manager.acquireNativeClient('acc')).toThrow('setup failed')
    expect(internals.generations.get('acc')?.gatewayOps).toBe(0)
  })

  it('keeps release idempotent and ignores stale-generation releases without pinning or breaking close', async () => {
    vi.useFakeTimers()
    const gw = fakeGateway(true)
    installFakeNative(gw)
    await manager.ensure('bot', 'acc', { show: true })
    const session = internals.sessions.get('acc')!

    // Double release does not decrement twice or extend lastUseAt a second time.
    const lease = manager.acquireNativeClient('acc')
    await vi.advanceTimersByTimeAsync(60_000)
    const firstReleasedAt = Date.now()
    lease.release()
    expect(session.lastUseAt).toBe(firstReleasedAt)
    expect(internals.generations.get('acc')?.gatewayOps).toBe(0)

    await vi.advanceTimersByTimeAsync(MUSE_IDLE_MS - 60_000)
    lease.release()
    expect(session.lastUseAt).toBe(firstReleasedAt)
    expect(internals.generations.get('acc')?.gatewayOps).toBe(0)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(gw.close).toHaveBeenCalledTimes(1)
    expect(manager.getStatus('acc')).toMatchObject({ ready: false, phase: 'idle' })

    // Releasing a lease from an invalidated generation (proxy rebind) must not touch lastUseAt
    // or keep the replacement generation pinned.
    const gw2 = fakeGateway(true)
    installFakeNative(gw2)
    const staleLease = manager.acquireNativeClient('acc')
    const oldGeneration = internals.generations.get('acc')!
    expect(oldGeneration.gatewayOps).toBe(1)

    const resume = manager.pauseAccountProxy('acc')
    expect(internals.generations.get('acc')).not.toBe(oldGeneration)
    expect(oldGeneration.controller.signal.aborted).toBe(true)
    session.lastUseAt = undefined

    staleLease.release()
    expect(oldGeneration.gatewayOps).toBe(0)
    expect(session.lastUseAt).toBeUndefined()
    expect(internals.generations.get('acc')?.gatewayOps ?? 0).toBe(0)

    const gw3 = fakeGateway(true)
    installFakeNative(gw3)
    resume()
    await manager.refreshSession('acc')
    expect(gw3.close).toHaveBeenCalledTimes(1)
    expect(manager.getStatus('acc')).toMatchObject({ ready: false, phase: 'idle' })

    // Releasing after destroyAccount must not re-add pendingTouch or leak timers.
    const gw4 = fakeGateway(true)
    installFakeNative(gw4)
    await manager.ensure('bot', 'acc', { show: true })
    const destroyedLease = manager.acquireNativeClient('acc')
    manager.destroyAccount('acc')
    expect(internals.pendingTouch.has('acc')).toBe(false)
    destroyedLease.release()
    expect(internals.pendingTouch.has('acc')).toBe(false)
    expect(internals.sessions.has('acc')).toBe(false)
    expect(internals.generations.has('acc')).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('B2: touches the session and blocks idle disconnect while listSchedules (rpcNative) is in flight', async () => {
    const gw = fakeGateway(true)
    installFakeNative(gw)
    await manager.ensure('bot', 'acc', { show: true })
    const session = internals.sessions.get('acc')!
    session.lastUseAt = 1

    const requestEntered = deferred()
    const requestGate = deferred<unknown>()
    gw.request.mockImplementation(async (method: string) => {
      if (method === 'tasks.list') {
        requestEntered.resolve()
        return requestGate.promise
      }
      return { pending: [] }
    })

    const listing = manager.listSchedules('acc')
    await requestEntered.promise
    expect(session.lastUseAt).toBeGreaterThan(1)
    expect(internals.generations.get('acc')?.gatewayOps).toBe(1)

    // Even if the idle window expires while the RPC is open, the tick must not tear it down.
    session.lastUseAt = undefined
    await manager.refreshSession('acc')
    expect(internals.native.dispose).not.toHaveBeenCalled()
    expect(manager.getStatus('acc')).toMatchObject({ ready: true, phase: 'ready' })

    requestGate.resolve({ jobs: [] })
    await expect(listing).resolves.toEqual([])
    expect(internals.generations.get('acc')?.gatewayOps).toBe(0)

    // Once settled and unused again, the next tick idles the account normally.
    session.lastUseAt = undefined
    await manager.refreshSession('acc')
    expect(internals.native.dispose).toHaveBeenCalledTimes(1)
    expect(manager.getStatus('acc')).toMatchObject({ ready: false, phase: 'idle' })
  })

  it('refreshes last-use when an rpcNative gateway op settles and cleans up timers/subscriptions on idle', async () => {
    vi.useFakeTimers()
    const gw = fakeGateway(true)
    installFakeNative(gw)
    await manager.ensure('bot', 'acc', { show: true })
    const timersAfterEnsure = vi.getTimerCount()
    const session = internals.sessions.get('acc')!

    const requestEntered = deferred()
    const requestGate = deferred<unknown>()
    gw.request.mockImplementation(async (method: string) => {
      if (method === 'tasks.list') {
        requestEntered.resolve()
        return requestGate.promise
      }
      return { pending: [] }
    })

    const op = manager.rpc('acc', 'tasks.list', {})
    await requestEntered.promise
    expect(internals.generations.get('acc')?.gatewayOps).toBe(1)

    // The RPC stays open past MUSE_IDLE_MS; 12s poll ticks must not tear down the gateway.
    await vi.advanceTimersByTimeAsync(MUSE_IDLE_MS + 12_000)
    expect(gw.close).not.toHaveBeenCalled()
    expect(manager.getStatus('acc')).toMatchObject({ ready: true, phase: 'ready' })

    const settledAt = Date.now()
    requestGate.resolve({ jobs: [] })
    await expect(op).resolves.toEqual({ jobs: [] })
    expect(internals.generations.get('acc')?.gatewayOps).toBe(0)
    expect(session.lastUseAt).toBe(settledAt)

    // Immediate post-settle tick keeps the account online for a fresh MUSE_IDLE_MS grace window.
    await manager.refreshSession('acc')
    expect(gw.close).not.toHaveBeenCalled()
    expect(manager.getStatus('acc')).toMatchObject({ ready: true, phase: 'ready' })

    // A subscription push during the grace window arms a coalesced refetch timer; goIdle must cancel it.
    const onEvent = vi.fn().mockResolvedValue(undefined)
    internals.ensureSubscription('acc', 'tasks.subscribe', onEvent)
    const subscribeIndex = gw.subscribe.mock.calls.findIndex((call) => call[0] === 'tasks.subscribe')
    const subscriptionHandle = await gw.subscribe.mock.results[subscribeIndex]!.value
    const onPush = gw.subscribe.mock.calls[subscribeIndex]![2] as () => void
    onPush()
    onPush()
    expect(onEvent).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(timersAfterEnsure + 1)

    // Once MUSE_IDLE_MS elapses after settle, the account idles and closes with no leaked timers.
    await vi.advanceTimersByTimeAsync(MUSE_IDLE_MS)
    expect(gw.close).toHaveBeenCalledTimes(1)
    expect(manager.getStatus('acc')).toMatchObject({ ready: false, phase: 'idle' })
    expect(subscriptionHandle.cancel).toHaveBeenCalledWith('disposed')
    expect(vi.getTimerCount()).toBe(timersAfterEnsure)

    manager.destroyAccount('acc')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    {
      label: 'previewWorkspaceFile',
      park: (gw: FakeGateway, entered: () => void, gate: Promise<unknown>) =>
        gw.requestBinary.mockImplementationOnce(async () => { entered(); return gate }),
      start: () => manager.previewWorkspaceFile('acc', 'workspace/notes.txt'),
      release: { status: 200, contentType: 'text/plain', body: Buffer.from('hello'), contentLength: 5, truncated: false }
    },
    {
      label: 'rpc(MUSE_WORKSPACE_DOWNLOAD)',
      park: (gw: FakeGateway, entered: () => void, gate: Promise<unknown>) =>
        gw.requestBinary.mockImplementationOnce(async () => { entered(); return gate }),
      start: () => manager.rpc('acc', MUSE_WORKSPACE_DOWNLOAD, { path: 'workspace/notes.txt' }),
      release: { status: 200, contentType: 'text/plain', body: Buffer.from('hello'), contentLength: 5, truncated: false }
    },
    {
      label: 'uploadWorkspaceFile',
      park: (gw: FakeGateway, entered: () => void, gate: Promise<unknown>) => {
        let parked = false
        gw.request.mockImplementation(async (method: string) => {
          if (method === 'fs.write' && !parked) { parked = true; entered(); return gate }
          return { pending: [] }
        })
      },
      start: () => manager.uploadWorkspaceFile('acc', {
        filename: 'notes.txt', mimeType: 'text/plain', dataBase64: Buffer.from('hello').toString('base64')
      }),
      release: {}
    }
  ])('B2: $label touches the session and holds the gateway open across a tick', async ({ park, start, release }) => {
    const gw = fakeGateway(true)
    installFakeNative(gw)
    await manager.ensure('bot', 'acc', { show: true })
    const session = internals.sessions.get('acc')!
    session.lastUseAt = 1

    const entered = deferred()
    const gate = deferred<unknown>()
    park(gw, () => entered.resolve(), gate.promise)

    const op = start()
    await entered.promise
    expect(session.lastUseAt).toBeGreaterThan(1)
    expect(internals.generations.get('acc')?.gatewayOps).toBe(1)

    session.lastUseAt = undefined
    await manager.refreshSession('acc')
    expect(internals.native.dispose).not.toHaveBeenCalled()
    expect(manager.getStatus('acc')).toMatchObject({ ready: true, phase: 'ready' })

    gate.resolve(release)
    await op
    expect(internals.generations.get('acc')?.gatewayOps).toBe(0)
  })

  it('B2: releases the gateway-op counter when an RPC fails', async () => {
    const gw = fakeGateway(true)
    installFakeNative(gw)
    await manager.ensure('bot', 'acc', { show: true })
    gw.request.mockImplementation(async (method: string) => {
      if (method === 'tasks.list') throw new Error('boom')
      return { pending: [] }
    })

    await expect(manager.listSchedules('acc')).rejects.toThrow('boom')
    expect(internals.generations.get('acc')?.gatewayOps).toBe(0)
  })

  it('B3: background ensure() respects reconnect backoff while ensure({ show: true }) bypasses it', async () => {
    const gw = fakeGateway(false)
    gw.connect.mockRejectedValue(new Error('network down'))
    installFakeNative(gw)

    await manager.ensure('bot', 'acc', { show: true })
    const session = internals.sessions.get('acc')!
    expect(gw.connect).toHaveBeenCalledTimes(1)
    const backoffUntil = session.nextConnectAt
    expect(backoffUntil).toBeGreaterThan(Date.now())

    // Background callers (adapter.ensureSession, rpc(), syncIdentity) must not reset the backoff.
    await manager.ensure('bot', 'acc')
    await manager.ensure('bot', 'acc')
    expect(gw.connect).toHaveBeenCalledTimes(1)
    expect(session.nextConnectAt).toBe(backoffUntil)

    // An explicit user open may retry immediately.
    await manager.ensure('bot', 'acc', { show: true })
    expect(gw.connect).toHaveBeenCalledTimes(2)
    expect(session.connectFailures).toBe(2)
    expect(session.nextConnectAt).toBeGreaterThan(backoffUntil!)
  })

  it('goIdle cancels pending coalesced subscription refetch timers', async () => {
    vi.useFakeTimers()
    const gw = fakeGateway(true)
    installFakeNative(gw)
    await manager.ensure('bot', 'acc', { show: true })

    const onEvent = vi.fn().mockResolvedValue(undefined)
    internals.ensureSubscription('acc', 'tasks.subscribe', onEvent)
    const onPush = gw.subscribe.mock.calls[0]![2] as () => void
    const timersBefore = vi.getTimerCount()
    onPush()
    onPush()
    expect(onEvent).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(timersBefore + 1)

    internals.sessions.get('acc')!.lastUseAt = undefined
    await manager.refreshSession('acc')
    expect(manager.getStatus('acc')).toMatchObject({ phase: 'idle' })
    expect(vi.getTimerCount()).toBe(timersBefore)

    vi.advanceTimersByTime(60_000)
    expect(onEvent).toHaveBeenCalledTimes(1)
  })

  it('destroyAccount prunes backgroundOnline (persisted) and pendingTouch, while destroyAll keeps the preference', async () => {
    manager.setBackgroundOnline('keep', true)
    manager.setBackgroundOnline('drop', true)
    expect(internals.pendingTouch.has('drop')).toBe(true)
    expect(persistedBackgroundOnline()).toEqual(['drop', 'keep'])

    manager.destroyAccount('drop')
    expect(manager.getBackgroundOnline('drop')).toBe(false)
    expect(internals.pendingTouch.has('drop')).toBe(false)
    expect(persistedBackgroundOnline()).toEqual(['keep'])

    // Window close / app quit must not erase the saved preference for the next launch.
    await manager.ensure('bot', 'keep')
    manager.destroyAll()
    expect(persistedBackgroundOnline()).toEqual(['keep'])
  })
})

describe('museReconnectDelayMs', () => {
  it('doubles 12s → 24s → … capped at 5min with ±20% jitter', () => {
    const cases = [
      { failures: 0, base: 12_000 },
      { failures: 1, base: 12_000 },
      { failures: 2, base: 24_000 },
      { failures: 3, base: 48_000 },
      { failures: 4, base: 96_000 },
      { failures: 5, base: 192_000 },
      { failures: 6, base: 300_000 },
      { failures: 99, base: 300_000 }
    ]
    for (const { failures, base } of cases) {
      const min = Math.round(base * 0.8)
      const max = Math.round(base * 1.2)
      expect(museReconnectDelayMs(failures, () => 0)).toBe(min)
      expect(museReconnectDelayMs(failures, () => 0.5)).toBe(base)
      expect(museReconnectDelayMs(failures, () => 0.999_999)).toBeGreaterThan(base)
      expect(museReconnectDelayMs(failures, () => 0.999_999)).toBeLessThanOrEqual(max)
      for (let i = 0; i < 200; i++) {
        const delay = museReconnectDelayMs(failures)
        expect(delay).toBeGreaterThanOrEqual(min)
        expect(delay).toBeLessThanOrEqual(max)
      }
    }
  })
})
