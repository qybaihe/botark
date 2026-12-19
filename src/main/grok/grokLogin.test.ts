import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  proxyFetch: vi.fn()
}))

class FakeBrowserWindow extends EventEmitter {
  static instances: FakeBrowserWindow[] = []
  destroyed = false
  webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
    executeJavaScript: vi.fn(async () => ''),
    getURL: vi.fn(() => 'https://cursor.com/loginDeepControl'),
    isDestroyed: () => this.destroyed
  })

  constructor(_opts?: unknown) {
    super()
    FakeBrowserWindow.instances.push(this)
  }

  isDestroyed() {
    return this.destroyed
  }

  async loadURL(_url: string) {}

  close() {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('closed')
  }

  show() {}
  focus() {}
}

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/botark-grok-login-test' },
  BrowserWindow: FakeBrowserWindow,
  session: {
    fromPartition: () => ({
      cookies: { get: vi.fn(async () => []) }
    })
  },
  shell: { openExternal: vi.fn(async () => undefined) }
}))
vi.mock('../appIcon', () => ({ getAppWindowIcon: () => undefined }))
vi.mock('../googleOAuthUaGuard', () => ({
  attachGoogleOAuthWebContentsGuard: () => undefined,
  buildGoogleFallbackBannerScript: () => '',
  GOOGLE_BLOCK_CHECK_SCRIPT: '',
  installGoogleOAuthHeaderGuard: () => undefined,
  isGoogleBlockedOrPasskeyText: () => false
}))
vi.mock('../muse/accountProxy', () => ({
  loadAccountProxyUrl: async () => undefined,
  applyProxyToPartition: async () => undefined,
  ProxyConfigUnreadableError: class ProxyConfigUnreadableError extends Error {}
}))
vi.mock('../proxyTransport', () => ({
  proxyFetch: state.proxyFetch,
  proxyWsAgent: () => undefined
}))
vi.mock('./grokMachineId', () => ({ getOrCreateGrokMachineId: () => 'machine-fixture' }))

const { cancelGrokLogin, openGrokLoginWindow } = await import('./grokLogin')

beforeEach(() => {
  FakeBrowserWindow.instances.length = 0
  state.proxyFetch.mockReset()
  state.proxyFetch.mockImplementation((_proxy: unknown, _url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      if (!init?.signal) return
      init.signal.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
    })
  )
})

afterEach(() => {
  for (const win of FakeBrowserWindow.instances) win.close()
  vi.useRealTimers()
})

describe('openGrokLoginWindow poll cancellation', () => {
  it('aborts an in-flight /auth/poll request immediately when the login window closes', async () => {
    const events: unknown[] = []
    const { onGrokAuthCaptured } = await import('./grokLogin')
    const off = onGrokAuthCaptured((ev) => events.push(ev))
    try {
      await openGrokLoginWindow('acc-window-close')
      await vi.waitFor(() => expect(state.proxyFetch).toHaveBeenCalledOnce())
      const signal = state.proxyFetch.mock.calls[0]![2]?.signal
      expect(signal?.aborted).toBe(false)

      const win = FakeBrowserWindow.instances[0]!
      win.close()

      await vi.waitFor(() => expect(signal?.aborted).toBe(true), { timeout: 150 })
      expect(events).toEqual([{ accountId: 'acc-window-close', signedIn: false, windowClosed: true }])
    } finally {
      off()
    }
  })

  it('aborts an in-flight /auth/poll request immediately on cancelGrokLogin', async () => {
    await openGrokLoginWindow('acc-cancel')
    await vi.waitFor(() => expect(state.proxyFetch).toHaveBeenCalledOnce())
    const signal = state.proxyFetch.mock.calls[0]![2]?.signal
    expect(signal?.aborted).toBe(false)

    cancelGrokLogin('acc-cancel')

    await vi.waitFor(() => expect(signal?.aborted).toBe(true), { timeout: 150 })
  })
})
