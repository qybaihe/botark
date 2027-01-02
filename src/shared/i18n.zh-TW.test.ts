import { describe, expect, it } from 'vitest'
import { desktopNotices } from '../renderer/src/lib/desktopNotices'
import { ZH } from '../renderer/src/lib/i18n.zh'
import { CA } from './i18n.ca'
import { ZH_TW } from './i18n.zh-TW'
import { displayLocaleFromTag, isDisplayLocale } from './displayLocale'

const slots = (text: string) => (text.match(/\{\{[^{}]+\}\}|\{[^{}]+\}|%[sdif]/g) ?? []).sort()

describe('Traditional Chinese (Taiwan)', () => {
  it('keeps saved locales distinct and normalizes system tags', () => {
    expect(isDisplayLocale('zh-TW')).toBe(true)
    expect(isDisplayLocale('zh')).toBe(true)
    expect(isDisplayLocale('zh-Hant')).toBe(false)
    for (const tag of ['zh-TW', 'ZH_hant', 'zh-Hant-HK', 'zh-MO']) {
      expect(displayLocaleFromTag(tag)).toBe('zh-TW')
    }
    for (const tag of ['zh', 'zh-CN', 'zh-Hans', 'zh-SG']) {
      expect(displayLocaleFromTag(tag)).toBe('zh')
    }
  })

  it('covers renderer, notice and extended desktop dictionary keys', () => {
    const keys = new Set([...Object.keys(ZH), ...Object.values(desktopNotices), ...Object.keys(CA)])
    expect([...keys].filter((key) => !Object.hasOwn(ZH_TW, key))).toEqual([])
    expect(ZH_TW.Language).toBe('語言')
    expect(ZH_TW.Save).toBe('儲存')
    expect(ZH_TW.Cancel).toBe('取消')
  })

  it('retains all placeholders including repeated slots', () => {
    for (const [key, value] of Object.entries(ZH_TW)) {
      expect(value.trim(), key).not.toBe('')
      expect(slots(value), key).toEqual(slots(key))
    }
  })
})
