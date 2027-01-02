import { describe, expect, it } from 'vitest'
import { MIME_EXTENSIONS, extensionForMime, normalizeMimeType } from './mimeExtensions'

describe('shared MIME → extension map', () => {
  it('is a Map without Object.prototype inheritance', () => {
    expect(MIME_EXTENSIONS).toBeInstanceOf(Map)
    expect(Object.getPrototypeOf(MIME_EXTENSIONS)).toBe(Map.prototype)
  })

  it.each([
    ['text/plain', '.txt'],
    ['text/markdown', '.md'],
    ['text/csv', '.csv'],
    ['application/json', '.json'],
    ['application/pdf', '.pdf'],
    ['application/zip', '.zip'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
    ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
    ['image/png', '.png'],
    ['image/jpeg', '.jpg'],
    ['image/jpg', '.jpg'],
    ['image/webp', '.webp'],
    ['image/gif', '.gif'],
    ['image/avif', '.avif'],
    ['image/bmp', '.bmp'],
    ['audio/mpeg', '.mp3'],
    ['audio/mp3', '.mp3'],
    ['audio/mp4', '.m4a'],
    ['audio/x-m4a', '.m4a'],
    ['audio/aac', '.aac'],
    ['audio/flac', '.flac'],
    ['audio/wav', '.wav'],
    ['audio/x-wav', '.wav'],
    ['audio/wave', '.wav'],
    ['audio/vnd.wave', '.wav'],
    ['audio/ogg', '.ogg'],
    ['audio/opus', '.opus'],
    ['video/mp4', '.mp4'],
    ['video/webm', '.webm'],
    ['video/quicktime', '.mov'],
    ['video/x-quicktime', '.mov'],
    ['video/x-matroska', '.mkv'],
    ['video/x-msvideo', '.avi']
  ])('maps %s → %s (case-insensitive, ignoring parameters)', (mime, ext) => {
    expect(extensionForMime(mime)).toBe(ext)
    expect(extensionForMime(`${mime.toUpperCase()}; charset=binary`)).toBe(ext)
    expect(extensionForMime(`  ${mime} `)).toBe(ext)
  })

  it.each(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'get', 'set'])(
    'returns undefined for prototype / Map method key %s',
    (key) => {
      expect(extensionForMime(key)).toBeUndefined()
      expect(extensionForMime(`${key}; charset=utf-8`)).toBeUndefined()
    }
  )

  it('returns undefined for empty or unknown MIME types', () => {
    expect(extensionForMime(undefined)).toBeUndefined()
    expect(extensionForMime('')).toBeUndefined()
    expect(extensionForMime('application/octet-stream')).toBeUndefined()
    expect(extensionForMime('application/x-unknown')).toBeUndefined()
  })

  it('never maps scriptable or executable MIME types and only emits simple lowercase extensions', () => {
    for (const unsafe of [
      'application/javascript',
      'text/javascript',
      'application/ecmascript',
      'application/xhtml+xml',
      'application/x-msdownload',
      'application/x-msdos-program',
      'application/vnd.microsoft.portable-executable',
      'application/x-executable',
      'application/x-sh',
      'application/x-bat',
      'application/x-apple-diskimage'
    ]) {
      expect(extensionForMime(unsafe)).toBeUndefined()
    }
    for (const ext of MIME_EXTENSIONS.values()) {
      expect(ext).toMatch(/^\.[a-z0-9]{1,10}$/)
    }
  })

  it('normalizes MIME parameters, case, and surrounding whitespace', () => {
    expect(normalizeMimeType(' Video/MP4 ; codecs=avc1')).toBe('video/mp4')
    expect(normalizeMimeType(undefined)).toBe('')
  })
})
