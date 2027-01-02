/**
 * Safe suggested-save filename builder shared by main-process artifact downloads
 * (`muse-native/artifacts.ts`) and renderer downloads (`MediaPreview.tsx`).
 *
 * Guarantees:
 * - No path separators, traversal segments, NTFS-illegal characters, C0/C1 controls,
 *   lone UTF-16 surrogates, Bidi_Control characters, or invisible format characters (Cf) that
 *   could spoof the visible extension (e.g. RLO in `video\u202Emoc.mp4`). ZWJ (\u200D), ZWNJ
 *   (\u200C), and CGJ (\u034F) are kept so emoji sequences and Persian/Malayalam words stay intact.
 * - Windows device names (`CON`, `NUL`, `COM1`…) are prefixed even when padded with trailing
 *   spaces/dots (`CON .mp4`) or disguised with invisible joiners (`CO\u200CN`); joiners are
 *   normalized away for the reserved-name comparison only, never removed from the output.
 * - UTF-8 byte-bounded (and optionally code-point-bounded) truncation on grapheme
 *   cluster boundaries, preserving the extension and never leaving a trailing dot or
 *   space before it.
 */
import { extensionForMime } from './mimeExtensions'

/** POSIX/NTFS filename component limit is 255 UTF-8 bytes; leave headroom for suffixes. */
export const MAX_DOWNLOAD_FILENAME_UTF8_BYTES = 240
/** Pre-existing display-length bound for Muse artifact download names (#166 / #391). */
export const MAX_DOWNLOAD_FILENAME_CODE_POINTS = 120
/** Extensions up to 10 chars (`.markdown`, `.pptx`, …) count as an explicit suffix. */
const MAX_EXT_WITH_DOT_CHARS = 11

const UNSAFE_FILENAME_CHARS_RE = /[\x00-\x1f\x7f-\x9f<>:"/\\|?*]+/g
// All Bidi_Control characters (U+061C, U+200E/F, U+202A–U+202E, U+2066–U+2069) plus other invisible
// format characters (ZWSP, word joiner, soft hyphen, BOM, deprecated format controls, interlinear
// annotations, and smuggled TAG characters) and line/paragraph separators.
// ZWJ (U+200D), ZWNJ (U+200C, used in Persian/Arabic half-spaces and Malayalam chillu forms), and
// CGJ (U+034F) have Bidi_Class=BN or are combining marks — none can reorder or spoof an extension —
// so they are preserved in output and only normalized away during reserved-name comparison.
const FORMAT_AND_BIDI_CHARS_RE =
  /[\u00ad\u061c\u180e\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb\u{e0001}\u{e0020}-\u{e007f}]/gu
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g
const RESERVED_COMPARISON_JOINERS_RE = /[\u200c\u200d]/g
// Windows also reserves superscript-digit variants such as COM¹ and LPT³.
const WINDOWS_RESERVED_STEM_RE = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i
const LEADING_DOTS_AND_SPACES_RE = /^[.\s]+/
const TRAILING_DOTS_AND_SPACES_RE = /[.\s]+$/

const utf8Encoder = new TextEncoder()
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length
}

function codePointLength(value: string): number {
  let count = 0
  for (const _char of value) count += 1
  return count
}

/** Truncate to at most `maxBytes` UTF-8 bytes and `maxCodePoints` code points without splitting grapheme clusters. */
export function truncateUtf8Bytes(
  value: string,
  maxBytes: number,
  maxCodePoints = Number.POSITIVE_INFINITY
): string {
  if (maxBytes <= 0 || maxCodePoints <= 0) return ''
  let bytes = 0
  let codePoints = 0
  let out = ''
  for (const { segment } of graphemeSegmenter.segment(value)) {
    const nextBytes = utf8ByteLength(segment)
    const nextCodePoints = codePointLength(segment)
    if (bytes + nextBytes > maxBytes || codePoints + nextCodePoints > maxCodePoints) break
    out += segment
    bytes += nextBytes
    codePoints += nextCodePoints
  }
  return out
}

/**
 * Windows treats the stem before the first dot as the device name after trimming trailing
 * spaces and dots, so `CON`, `CON.txt`, and `CON .mp4` are all reserved. Invisible format
 * characters and joiners (ZWNJ/ZWJ) are ignored for this comparison only — never stripped
 * from the returned filename — so `CO\u200CN` is still prefixed while `می\u200Cروم` is untouched.
 */
export function isWindowsReservedFilename(name: string): boolean {
  const dot = name.indexOf('.')
  const stem = (dot >= 0 ? name.slice(0, dot) : name)
    .replace(LONE_SURROGATE_RE, '')
    .replace(FORMAT_AND_BIDI_CHARS_RE, '')
    .replace(RESERVED_COMPARISON_JOINERS_RE, '')
    .replace(TRAILING_DOTS_AND_SPACES_RE, '')
  return WINDOWS_RESERVED_STEM_RE.test(stem)
}

export interface SanitizeFilenameOptions {
  /** Stem used when the input sanitizes to nothing. Defaults to `'download'`. */
  fallback?: string
  /** MIME type used to restore a missing extension. */
  mimeType?: string
  /** Consulted only when `mimeType` yields no known extension. */
  fallbackMimeType?: string
  /** Hard UTF-8 byte cap for the whole filename, including the extension. */
  maxBytes?: number
  /** Optional UTF-8 byte cap for the stem alone. */
  maxStemBytes?: number
  /** Optional code-point cap for the whole filename, including the extension. */
  maxCodePoints?: number
}

export function sanitizeFilenameForSave(
  rawName: string | undefined,
  options: SanitizeFilenameOptions = {}
): string {
  const fallback = options.fallback || 'download'
  const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_FILENAME_UTF8_BYTES
  const maxStemBytes = options.maxStemBytes ?? maxBytes
  const maxCodePoints = options.maxCodePoints ?? Number.POSITIVE_INFINITY

  const baseOnly = (rawName ?? '').trim().split(/[/\\]/).pop() || fallback
  let candidate = baseOnly
    .replace(LONE_SURROGATE_RE, '')
    .replace(FORMAT_AND_BIDI_CHARS_RE, '')
    .replace(UNSAFE_FILENAME_CHARS_RE, '_')
    .replace(/\.\.+/g, '_')
    .replace(LEADING_DOTS_AND_SPACES_RE, '')
    .replace(TRAILING_DOTS_AND_SPACES_RE, '')
  if (!candidate) candidate = fallback
  if (isWindowsReservedFilename(candidate)) candidate = `_${candidate}`

  let dotIdx = candidate.lastIndexOf('.')
  let hasExt = dotIdx > 0 && dotIdx < candidate.length - 1 && candidate.length - dotIdx <= MAX_EXT_WITH_DOT_CHARS
  if (!hasExt) {
    const ext = extensionForMime(options.mimeType) ?? extensionForMime(options.fallbackMimeType)
    if (ext) {
      candidate = `${candidate}${ext}`
      dotIdx = candidate.lastIndexOf('.')
      hasExt = true
    }
  }

  const ext = hasExt ? candidate.slice(dotIdx) : ''
  const stem = hasExt ? candidate.slice(0, dotIdx) : candidate
  const stemByteBudget = Math.max(1, Math.min(maxStemBytes, maxBytes - utf8ByteLength(ext)))
  const stemCodePointBudget = Math.max(1, maxCodePoints - codePointLength(ext))
  if (utf8ByteLength(stem) <= stemByteBudget && codePointLength(stem) <= stemCodePointBudget) {
    return candidate
  }

  const trimmedStem =
    truncateUtf8Bytes(stem, stemByteBudget, stemCodePointBudget).replace(TRAILING_DOTS_AND_SPACES_RE, '') || fallback
  return `${trimmedStem}${ext}`
}
