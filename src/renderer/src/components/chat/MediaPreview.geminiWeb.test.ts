import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { desktopNotice } from '@/lib/desktopCopy'
import { usePrefsStore } from '@/store/prefsStore'
import { useBotStore } from '@/store/botStore'
import { fetchPlatformMediaBytes, isGeminiWebMediaHost, needsAuthProxyHttpUrl } from './MediaPreview'

describe('Gemini Web media preview & review regressions', () => {
  beforeEach(() => {
    useBotStore.setState({
      accounts: {
        acc_gw: { id: 'acc_gw', platformId: 'gemini-web', status: 'online', handle: 'gw@example.com', displayName: 'Gemini Web' }
      }
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    usePrefsStore.getState().setLocale('zh')
  })

  it('routes Google media URLs through the authenticated proxy instead of CSP-blocked direct https img loads', () => {
    expect(isGeminiWebMediaHost('https://lh3.googleusercontent.com/generated=png')).toBe(true)
    expect(isGeminiWebMediaHost('https://storage.googleapis.com/bucket/file.pdf')).toBe(true)
    expect(isGeminiWebMediaHost('https://googleusercontent.com.evil.com/a.png')).toBe(false)
    expect(needsAuthProxyHttpUrl('https://lh3.googleusercontent.com/generated=png')).toBe(true)
    expect(needsAuthProxyHttpUrl('https://lh3.ggpht.com/photo')).toBe(true)
  })

  it('fetches Gemini Web media bytes via geminiWeb.rpc fetchMedia', async () => {
    const rpc = vi.fn(async () => ({
      ok: true as const,
      status: 200,
      data: { dataBase64: 'iVBORw0KGgo=', mimeType: 'image/png', filename: 'diagram.png' }
    }))
    vi.stubGlobal('window', { electron: { geminiWeb: { rpc } } })

    const result = await fetchPlatformMediaBytes('acc_gw', {
      kind: 'image',
      path: 'https://lh3.googleusercontent.com/generated=png',
      name: 'diagram.png',
      mimeType: 'image/png'
    })
    expect(rpc).toHaveBeenCalledExactlyOnceWith({
      accountId: 'acc_gw',
      action: 'fetchMedia',
      url: 'https://lh3.googleusercontent.com/generated=png',
      name: 'diagram.png'
    })
    expect(result).toEqual({ dataBase64: 'iVBORw0KGgo=', mimeType: 'image/png', filename: 'diagram.png' })
  })

  it('localizes the combined missing-SID 401 session error in English', () => {
    usePrefsStore.getState().setLocale('en')
    const combined = 'Gemini 网页版拒绝验证 Google 会话（HTTP 401）。 当前缺少 SID / __Secure-1PSID 会话 Cookie：如果使用粘贴导入，请在浏览器开发者工具 Network 面板复制请求的 Cookie 标头或「Copy as cURL」（不要只复制 document.cookie）。'
    expect(desktopNotice(combined)).toBe(
      "Gemini Web refused to verify the Google session (HTTP 401). Session cookies (SID / __Secure-1PSID) are missing: if you pasted credentials, copy the request's Cookie header or Copy as cURL from your browser's Network panel (copying document.cookie alone is not enough)."
    )
  })

  it('requires importCredentials on GeminiWebBridge at the type level', () => {
    const base = {
      openLogin: async () => ({ accountId: 'a', signedIn: false, sessionCookieNames: [] }),
      cancelLogin: async () => undefined,
      clearAuth: async () => ({ signedIn: false as const }),
      authStatus: async () => ({ accountId: 'a', signedIn: false, sessionCookieNames: [] }),
      listAccounts: async () => [],
      sendMessage: async () => ({ ok: false as const, status: 400, message: 'x' }),
      cancelRun: async () => undefined,
      rpc: async () => ({ ok: false as const, status: 400, message: 'x' }),
      onEvent: () => () => undefined
    }
    const complete: import('@shared/bridge').GeminiWebBridge = {
      ...base,
      importCredentials: async () => ({ accountId: 'a', signedIn: false, sessionCookieNames: [] })
    }
    expect(typeof complete.importCredentials).toBe('function')
    // @ts-expect-error importCredentials must be implemented by every GeminiWebBridge (including E2E mock)
    const missing: import('@shared/bridge').GeminiWebBridge = base
    void missing
  })
})
