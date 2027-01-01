import { describe, expect, it, vi } from 'vitest'
import { createLocaleSync, resolveInitialLocale, usePrefsStore } from './prefsStore'

describe('initial display language', () => {
  it('defaults usePrefsStore to English under Vitest regardless of host OS locale', () => {
    expect(navigator.language).toBe('en-US')
    expect(usePrefsStore.getInitialState().locale).toBe('en')
  })

  it('matches supported system languages in preference order', () => {
    expect(resolveInitialLocale(['en-GB', 'zh-CN'])).toBe('en')
    expect(resolveInitialLocale(['zh-Hant-TW', 'en-US'])).toBe('zh-TW')
    expect(resolveInitialLocale(['fr', 'ZH_tw'])).toBe('zh-TW')
    expect(resolveInitialLocale(['zh-HK'])).toBe('zh-TW')
    expect(resolveInitialLocale(['zh-Hans-TW'])).toBe('zh')
    expect(resolveInitialLocale(['fr-CA', 'ZH_cn', 'en-US'])).toBe('zh')
    expect(resolveInitialLocale(['ja-JP', 'en-US'])).toBe('ja')
    expect(resolveInitialLocale(['fr-FR', 'JA_ja'])).toBe('ja')
    expect(resolveInitialLocale(['es-ES', 'en-US'])).toBe('es')
    expect(resolveInitialLocale(['fr-FR', 'ES_es'])).toBe('es')
    expect(resolveInitialLocale(['ko-KR', 'en-US'])).toBe('ko')
    expect(resolveInitialLocale(['fr-FR', 'CA_es', 'en-US'])).toBe('ca')
    expect(resolveInitialLocale(['ko', 'zh-CN'])).toBe('ko')
    expect(resolveInitialLocale(['fr-FR', 'KO_kr'])).toBe('ko')
  })

  it('falls back to English for unsupported or absent preferences', () => {
    expect(resolveInitialLocale(['fr-FR', 'de-DE'])).toBe('en')
    expect(resolveInitialLocale([])).toBe('en')
  })
})

describe('native locale synchronization', () => {
  it('sends the saved or initial preference and each language change, once', () => {
    const send = vi.fn()
    const sync = createLocaleSync(send)
    sync('zh')
    sync('zh')
    sync('zh-TW')
    sync('zh-TW')
    sync('en')
    sync('zh')
    expect(send.mock.calls).toEqual([['zh'], ['zh-TW'], ['en'], ['zh']])
  })
})

it('restores either Chinese selection from isolated storage after a reload', async () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('window', { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value)
  } })
  try {
    for (const locale of ['zh-TW', 'zh'] as const) {
      vi.resetModules()
      const { usePrefsStore: store } = await import('./prefsStore')
      store.getState().setLocale(locale)
      vi.resetModules()
      const { usePrefsStore: restored } = await import('./prefsStore')
      expect(restored.getState().locale).toBe(locale)
    }
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})
