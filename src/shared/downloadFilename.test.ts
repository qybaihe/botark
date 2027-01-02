import { describe, expect, it } from 'vitest'
import {
  MAX_DOWNLOAD_FILENAME_UTF8_BYTES,
  isWindowsReservedFilename,
  sanitizeFilenameForSave,
  truncateUtf8Bytes,
  utf8ByteLength
} from './downloadFilename'

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
const FORMAT_OR_BIDI =
  /[\u00ad\u061c\u180e\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb\u{e0001}\u{e0020}-\u{e007f}]/u
const BIDI_CONTROL = /\p{Bidi_Control}/u

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
function segmentsOf(value: string): string[] {
  return [...graphemes.segment(value)].map((s) => s.segment)
}

describe('UTF-8 byte & grapheme bounded truncation', () => {
  it('counts UTF-8 bytes for ASCII, CJK, and astral emoji', () => {
    expect(utf8ByteLength('abc')).toBe(3)
    expect(utf8ByteLength('文')).toBe(3)
    expect(utf8ByteLength('😀')).toBe(4)
    expect(utf8ByteLength('e\u0301')).toBe(3)
  })

  it('keeps 200×CJK + extension within the 240-byte budget and preserves the extension', () => {
    const out = sanitizeFilenameForSave(`${'文'.repeat(200)}.txt`)
    expect(utf8ByteLength(out)).toBeLessThanOrEqual(MAX_DOWNLOAD_FILENAME_UTF8_BYTES)
    expect(utf8ByteLength(out)).toBeLessThanOrEqual(255)
    expect(out).toBe(`${'文'.repeat(78)}.txt`)
  })

  it('keeps 200×emoji + extension within the 240-byte budget without splitting surrogate pairs', () => {
    const out = sanitizeFilenameForSave('😀'.repeat(200), { mimeType: 'video/mp4' })
    expect(utf8ByteLength(out)).toBe(240)
    expect(out).toBe(`${'😀'.repeat(59)}.mp4`)
    expect(out).not.toMatch(LONE_SURROGATE)
    expect(out).not.toContain('\uFFFD')
  })

  it('bounds mixed CJK/emoji/ASCII titles with an extension', () => {
    const out = sanitizeFilenameForSave(`${'标题😀Report'.repeat(30)}.pdf`)
    expect(utf8ByteLength(out)).toBeLessThanOrEqual(240)
    expect(out.endsWith('.pdf')).toBe(true)
    expect(out).not.toMatch(LONE_SURROGATE)
  })

  it('never splits ZWJ emoji sequences, combining marks, skin tones, or flags', () => {
    const family = '👨‍👩‍👧'
    const outFamily = sanitizeFilenameForSave(family.repeat(40), { mimeType: 'image/png' })
    const familyStem = outFamily.slice(0, -'.png'.length)
    expect(utf8ByteLength(outFamily)).toBeLessThanOrEqual(240)
    expect(segmentsOf(familyStem).every((g) => g === family)).toBe(true)
    expect(familyStem.endsWith('\u200d')).toBe(false)

    const accented = sanitizeFilenameForSave('e\u0301'.repeat(200))
    expect(segmentsOf(accented).every((g) => g === 'e\u0301')).toBe(true)

    const thumbs = sanitizeFilenameForSave('👍🏽'.repeat(100))
    expect(segmentsOf(thumbs).every((g) => g === '👍🏽')).toBe(true)

    // Each flag is 8 bytes (two regional indicators); a 15-byte budget must keep one whole flag
    // rather than three orphaned regional indicators (12 bytes).
    expect(truncateUtf8Bytes('🇯🇵'.repeat(50), 15)).toBe('🇯🇵')
  })

  it('strips trailing dots and spaces left at the truncation cut before appending the extension', () => {
    const dotCut = sanitizeFilenameForSave(`${'a'.repeat(115)}.${'b'.repeat(20)}.mp4`, { maxCodePoints: 120 })
    expect(dotCut).toBe(`${'a'.repeat(115)}.mp4`)
    expect(dotCut).not.toContain('..')

    const spaceCut = sanitizeFilenameForSave(`${'a'.repeat(115)} ${'b'.repeat(20)}.mp4`, { maxCodePoints: 120 })
    expect(spaceCut).toBe(`${'a'.repeat(115)}.mp4`)

    const noExtDotCut = sanitizeFilenameForSave(`${'a'.repeat(119)}.${'b'.repeat(20)}`, { maxCodePoints: 120 })
    expect(noExtDotCut).toBe('a'.repeat(119))
    expect(noExtDotCut).not.toMatch(/[.\s]$/)
  })
})

describe('Windows reserved names & trailing dots/spaces', () => {
  it.each(['CON', 'con.txt', 'CON .mp4', 'con  .MP4', 'COM1 .TXT', 'lpt9.pdf', 'NUL', 'aux ', 'PRN..txt', 'com¹.txt', 'LPT³'])(
    'detects %j as reserved',
    (name) => {
      expect(isWindowsReservedFilename(name)).toBe(true)
    }
  )

  it.each(['console.mp4', 'com0.mp4', 'com10.mp4', 'my-con.txt', 'content', 'null.png'])(
    'does not flag %j',
    (name) => {
      expect(isWindowsReservedFilename(name)).toBe(false)
    }
  )

  it('prefixes spaced/padded reserved device names before the extension', () => {
    expect(sanitizeFilenameForSave('CON .mp4', { mimeType: 'video/mp4' })).toBe('_CON .mp4')
    expect(sanitizeFilenameForSave('com1 .TXT')).toBe('_com1 .TXT')
    expect(sanitizeFilenameForSave('aux.', { mimeType: 'application/pdf' })).toBe('_aux.pdf')
    expect(sanitizeFilenameForSave('  LPT9  ', { mimeType: 'text/plain' })).toBe('_LPT9.txt')
  })

  it('cleans trailing dots and spaces before restoring a missing extension', () => {
    expect(sanitizeFilenameForSave('clip.', { mimeType: 'video/mp4' })).toBe('clip.mp4')
    expect(sanitizeFilenameForSave('clip.  ', { mimeType: 'video/mp4' })).toBe('clip.mp4')
    expect(sanitizeFilenameForSave('clip.mp4', { mimeType: 'video/mp4' })).toBe('clip.mp4')
    expect(sanitizeFilenameForSave('explicit.bin', { mimeType: 'video/mp4' })).toBe('explicit.bin')
  })
})

describe('bidi / format-character & lone-surrogate stripping', () => {
  it('strips RLO and other bidi/format controls so the extension cannot be spoofed', () => {
    expect(sanitizeFilenameForSave('video\u202Emoc.mp4')).toBe('videomoc.mp4')
    expect(sanitizeFilenameForSave('clip\u202Egpj', { mimeType: 'image/jpeg' })).toBe('clipgpj.jpg')
    const stripped = sanitizeFilenameForSave(
      '\ufeff\u200ba\u061cb\u200ec\u200fd\u202ae\u202bf\u202cg\u202dh\u202ei\u2066j\u2067k\u2068l\u2069m\u2060n\u00ado\u206ap\ufff9q',
      { mimeType: 'text/plain' }
    )
    expect(stripped).toBe('abcdefghijklmnopq.txt')
    expect(stripped).not.toMatch(FORMAT_OR_BIDI)
  })

  it('strips bidi characters before the reserved-name check so they cannot hide CON', () => {
    expect(sanitizeFilenameForSave('CO\u202EN', { mimeType: 'text/plain' })).toBe('_CON.txt')
  })

  it('strips every Unicode Bidi_Control code point', () => {
    const bidiControls = [
      '\u061c', '\u200e', '\u200f',
      '\u202a', '\u202b', '\u202c', '\u202d', '\u202e',
      '\u2066', '\u2067', '\u2068', '\u2069'
    ]
    for (const cp of bidiControls) {
      expect(cp).toMatch(BIDI_CONTROL)
      const out = sanitizeFilenameForSave(`a${cp}b.mp4`, { mimeType: 'video/mp4' })
      expect(out).toBe('ab.mp4')
      expect(out).not.toMatch(BIDI_CONTROL)
    }
    const combined = sanitizeFilenameForSave(`x${bidiControls.join('y')}z`, { mimeType: 'text/plain' })
    expect(combined).not.toMatch(BIDI_CONTROL)
  })

  it('preserves ZWNJ (Persian/Malayalam) and CGJ in output while still catching joiner-disguised device names', () => {
    // Persian half-space ("می‌روم") and Malayalam chillu ("അവൻ" written ന + ് + ZWNJ).
    expect(sanitizeFilenameForSave('می\u200cروم.mp4', { mimeType: 'video/mp4' })).toBe('می\u200cروم.mp4')
    expect(sanitizeFilenameForSave('می\u200cروم', { mimeType: 'audio/mpeg' })).toBe('می\u200cروم.mp3')
    expect(sanitizeFilenameForSave('അവന്\u200c.mp4', { mimeType: 'video/mp4' })).toBe('അവന്\u200c.mp4')
    expect(sanitizeFilenameForSave('a\u034fb.mp4')).toBe('a\u034fb.mp4')
    expect(isWindowsReservedFilename('می\u200cروم')).toBe(false)
    expect(isWindowsReservedFilename('അവന്\u200c')).toBe(false)

    // Joiners are normalized away for the reserved-name comparison only, never removed from output.
    expect(isWindowsReservedFilename('CO\u200cN')).toBe(true)
    expect(isWindowsReservedFilename('CO\u200dN')).toBe(true)
    expect(isWindowsReservedFilename('CO\u202eN')).toBe(true)
    expect(sanitizeFilenameForSave('CO\u200cN.mp4', { mimeType: 'video/mp4' })).toBe('_CO\u200cN.mp4')
    expect(sanitizeFilenameForSave('CO\u200dN', { mimeType: 'text/plain' })).toBe('_CO\u200dN.txt')
    expect(sanitizeFilenameForSave('NUL\u200c .pdf')).toBe('_NUL\u200c .pdf')
  })

  it('removes lone surrogates while keeping valid pairs and ZWJ emoji', () => {
    const out = sanitizeFilenameForSave('a\ud800b\udc00c😀👨‍👩‍👧', { mimeType: 'text/plain' })
    expect(out).toBe('abc😀👨‍👩‍👧.txt')
    expect(out).not.toMatch(LONE_SURROGATE)
  })

  it('falls back when the name is nothing but invisible format characters', () => {
    expect(sanitizeFilenameForSave('\u202e\u2066\ufeff\ud800', { fallback: 'download', mimeType: 'text/plain' })).toBe(
      'download.txt'
    )
  })
})

describe('MIME extension lookup hardening', () => {
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])('ignores prototype key MIME %s', (mime) => {
    expect(sanitizeFilenameForSave('clip', { mimeType: mime })).toBe('clip')
    expect(sanitizeFilenameForSave('clip', { mimeType: `${mime}; charset=utf-8` })).toBe('clip')
  })

  it('uses fallbackMimeType only when mimeType has no known extension', () => {
    expect(sanitizeFilenameForSave('report', { mimeType: 'application/octet-stream', fallbackMimeType: 'application/pdf' })).toBe(
      'report.pdf'
    )
    expect(sanitizeFilenameForSave('report', { mimeType: 'text/plain', fallbackMimeType: 'application/pdf' })).toBe(
      'report.txt'
    )
  })
})
