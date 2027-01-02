/**
 * Canonical MIME → filename-extension map shared by main-process download naming
 * (`muse-native/artifacts.ts`) and renderer download naming (`MediaPreview.tsx`).
 *
 * Backed by a `Map` rather than a plain object so lookups such as `__proto__` or
 * `constructor` can never resolve through `Object.prototype` into garbage suffixes.
 *
 * Entries only affect the suggested filename extension; they never enable inline
 * preview or auto-open behavior. Only inert document, image, audio, video, and
 * archive types (plus the pre-existing `text/html` / `image/svg+xml` entries) are
 * listed — scriptable and executable MIME types are intentionally excluded.
 */
export const MIME_EXTENSIONS: ReadonlyMap<string, string> = new Map<string, string>([
  // Documents & data
  ['text/plain', '.txt'],
  ['text/markdown', '.md'],
  ['text/x-markdown', '.md'],
  ['text/csv', '.csv'],
  ['text/tab-separated-values', '.tsv'],
  ['text/html', '.html'],
  ['application/json', '.json'],
  ['application/xml', '.xml'],
  ['text/xml', '.xml'],
  ['application/pdf', '.pdf'],
  ['application/zip', '.zip'],
  ['application/x-zip-compressed', '.zip'],
  ['application/gzip', '.gz'],
  ['application/x-gzip', '.gz'],
  ['application/msword', '.doc'],
  ['application/vnd.ms-excel', '.xls'],
  ['application/vnd.ms-powerpoint', '.ppt'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],

  // Images
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/pjpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['image/svg+xml', '.svg'],
  ['image/avif', '.avif'],
  ['image/bmp', '.bmp'],
  ['image/x-ms-bmp', '.bmp'],
  ['image/tiff', '.tiff'],
  ['image/heic', '.heic'],
  ['image/heif', '.heif'],

  // Audio
  ['audio/mpeg', '.mp3'],
  ['audio/mp3', '.mp3'],
  ['audio/x-mp3', '.mp3'],
  ['audio/mp4', '.m4a'],
  ['audio/x-m4a', '.m4a'],
  ['audio/aac', '.aac'],
  ['audio/aacp', '.aac'],
  ['audio/wav', '.wav'],
  ['audio/x-wav', '.wav'],
  ['audio/wave', '.wav'],
  ['audio/vnd.wave', '.wav'],
  ['audio/ogg', '.ogg'],
  ['application/ogg', '.ogg'],
  ['audio/opus', '.opus'],
  ['audio/flac', '.flac'],
  ['audio/x-flac', '.flac'],

  // Video
  ['video/mp4', '.mp4'],
  ['video/x-m4v', '.m4v'],
  ['video/quicktime', '.mov'],
  ['video/x-quicktime', '.mov'],
  ['video/webm', '.webm'],
  ['video/x-matroska', '.mkv'],
  ['video/x-msvideo', '.avi'],
  ['video/avi', '.avi'],
  ['video/msvideo', '.avi'],
  ['video/ogg', '.ogv']
])

/** Strip MIME parameters (`; charset=...`), trim, and lowercase. */
export function normalizeMimeType(mimeType?: string): string {
  return (mimeType ?? '').split(';', 1)[0]!.trim().toLowerCase()
}

/** Look up the canonical filename extension (with leading dot) for a MIME type. */
export function extensionForMime(mimeType?: string): string | undefined {
  const mime = normalizeMimeType(mimeType)
  return mime ? MIME_EXTENSIONS.get(mime) : undefined
}
