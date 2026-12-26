import type { DisplayLocale } from './displayLocale'

/** IPC surface dedicated to the update popup window (kept separate from the main bridge). */
export const UPDATE_WINDOW_CHANNELS = {
  getInfo: 'botark:update-window:info',
  updateNow: 'botark:update-window:update-now',
  remindLater: 'botark:update-window:remind-later',
  skipVersion: 'botark:update-window:skip',
  event: 'botark:update-window:event'
} as const

export const RELEASE_NOTES_MAX_LENGTH = 8_000
export const UPDATE_PROMPT_SNOOZE_MS = 24 * 60 * 60 * 1000
export const UPDATE_PREFERENCES_FILE = 'update-preferences.json'

export type UpdatePromptPhase = 'available' | 'downloading' | 'downloaded' | 'installing' | 'opened-release' | 'error'

export interface UpdatePromptInfo {
  appName: string
  currentVersion: string
  version: string
  /** Plain text only: HTML stripped, control/bidi chars removed, capped at RELEASE_NOTES_MAX_LENGTH. */
  releaseNotes: string
  releaseNotesTruncated: boolean
  /** True when in-place install is unavailable and "Update now" opens the GitHub release page. */
  manualInstall: boolean
  phase: UpdatePromptPhase
  percent?: number
  errorMessage?: string
  /** True when opened via a manual check for a version the user previously skipped. */
  wasSkipped: boolean
  locale: DisplayLocale
}

export type UpdateWindowEvent = { type: 'info'; info: UpdatePromptInfo }

/** Narrow preload surface exposed to the update popup only (`window.updateWindow`). */
export interface UpdateWindowBridge {
  getInfo(): Promise<UpdatePromptInfo>
  updateNow(): Promise<{ ok: true }>
  remindLater(): Promise<{ ok: true }>
  skipVersion(): Promise<{ ok: true }>
  onEvent(listener: (event: UpdateWindowEvent) => void): () => void
}

export interface UpdatePromptPreferences {
  skippedVersion?: string
  snoozedVersion?: string
  snoozedUntil?: number
}

export interface ParsedSemver {
  core: [number, number, number]
  prerelease: Array<number | string>
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i

export function parseSemver(version: string): ParsedSemver | null {
  if (typeof version !== 'string') return null
  const match = SEMVER_RE.exec(version.trim())
  if (!match) return null
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease }
}

/** Canonical form without a leading `v` or build metadata (`v1.2.3+build.1` -> `1.2.3`). */
export function normalizeSemver(version: string): string | null {
  const parsed = parseSemver(version)
  if (!parsed) return null
  const core = parsed.core.join('.')
  return parsed.prerelease.length ? `${core}-${parsed.prerelease.join('.')}` : core
}

/** Semver 2.0 precedence: returns -1, 0, or 1; `null` when either side is not valid semver. */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i++) {
    if (pa.core[i]! > pb.core[i]!) return 1
    if (pa.core[i]! < pb.core[i]!) return -1
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i++) {
    const ai = pa.prerelease[i]
    const bi = pb.prerelease[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    if (typeof ai === 'number' && typeof bi === 'number') return ai > bi ? 1 : -1
    if (typeof ai === 'number') return -1
    if (typeof bi === 'number') return 1
    return ai > bi ? 1 : -1
  }
  return 0
}

/** True when `remote` outranks `current`. An unparseable remote is never newer; an unparseable current yields true. */
export function isNewerSemver(remote: string, current: string): boolean {
  const r = parseSemver(remote)
  if (!r) return false
  if (!parseSemver(current)) return true
  return compareSemver(remote, current) === 1
}

/** True when `candidate` is the skipped version or older. Invalid skip values fail open (prompt). */
export function isVersionSkipped(candidate: string, skippedVersion: string | undefined): boolean {
  if (!skippedVersion) return false
  const cmp = compareSemver(candidate, skippedVersion)
  if (cmp === null) return false
  return cmp <= 0
}

function isSameVersion(a: string, b: string | undefined): boolean {
  if (!b) return false
  return compareSemver(a, b) === 0
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    const lower = entity.toLowerCase()
    if (lower.startsWith('#x') || lower.startsWith('#')) {
      const code = lower.startsWith('#x') ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return ''
      return String.fromCodePoint(code)
    }
    return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower]! : whole
  })
}

// C0 (except \t, \n), DEL, C1, bidi overrides/isolates/marks, zero-width space/joiner-non-joiner, BOM.
// ZWJ (\u200D) is preserved so emoji sequences stay intact.
const UNSAFE_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g

const RAW_TEXT_BLOCKS_RE = /<(script|style|iframe|noscript|template|object|svg|math|head)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi
const HTML_COMMENTS_RE = /<!--[\s\S]*?(?:-->|$)/g
const MARKDOWN_IMAGE_RE = /!\[([^\]\n]*)\]\([^)\n]*\)/g
const AUTOLINK_RE = /<(https?:\/\/[^>\s]+)>/gi

function extractRawNotes(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) {
    const parts: string[] = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const note = (item as { note?: unknown }).note
      const version = (item as { version?: unknown }).version
      if (typeof note !== 'string' || !note.trim()) continue
      const heading = raw.length > 1 && typeof version === 'string' && parseSemver(version) ? `## ${version.trim()}\n` : ''
      parts.push(`${heading}${note}`)
    }
    return parts.join('\n\n')
  }
  return ''
}

/**
 * Turn untrusted GitHub release notes (Markdown or HTML) into safe plain text for React text-node rendering.
 * Never returns HTML; strips scripts/styles/tags/images, decodes entities, removes control/bidi characters,
 * drops non-http(s) link targets, and caps the output at `maxLength` without splitting surrogate pairs.
 */
export function sanitizeReleaseNotes(raw: unknown, maxLength = RELEASE_NOTES_MAX_LENGTH): { text: string; truncated: boolean } {
  let text = extractRawNotes(raw).replace(/\r\n?/g, '\n')
  if (!text) return { text: '', truncated: false }

  text = text
    .replace(RAW_TEXT_BLOCKS_RE, '')
    .replace(HTML_COMMENTS_RE, '')
    .replace(MARKDOWN_IMAGE_RE, '$1')
    .replace(AUTOLINK_RE, '$1')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<hr\b[^>]*>/gi, '\n---\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(?:p|div|li|h[1-6]|tr|ul|ol|blockquote|pre|section|article)\s*>/gi, '\n')
    .replace(/<h[1-6]\b[^>]*>/gi, '\n')
    // Strip any remaining tags, declarations, processing instructions, and dangling tag openers.
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/<[!?][^>]*>?/g, '')
    .replace(/<\/?[a-zA-Z][^>]*$/g, '')

  text = decodeEntities(text).replace(UNSAFE_CHARS_RE, '')

  // Markdown links: keep http(s) targets as plain text; drop javascript:/data:/file: targets.
  text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_whole, label: string, url: string) =>
    /^https?:\/\//i.test(url) ? `${label} (${url})` : label
  )

  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  const cap = Math.max(0, Math.floor(maxLength))
  if (text.length <= cap) return { text, truncated: false }
  let end = cap
  const last = text.charCodeAt(end - 1)
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1
  return { text: text.slice(0, end).trimEnd(), truncated: true }
}

/** Strict validator for the on-disk preferences file. Unknown extra keys are ignored; bad field types reject. */
export function parseUpdatePromptPreferences(raw: unknown): UpdatePromptPreferences | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const out: UpdatePromptPreferences = {}
  if (record['skippedVersion'] !== undefined) {
    if (typeof record['skippedVersion'] !== 'string') return null
    const normalized = normalizeSemver(record['skippedVersion'])
    if (!normalized) return null
    out.skippedVersion = normalized
  }
  if (record['snoozedVersion'] !== undefined) {
    if (typeof record['snoozedVersion'] !== 'string') return null
    const normalized = normalizeSemver(record['snoozedVersion'])
    if (!normalized) return null
    out.snoozedVersion = normalized
  }
  if (record['snoozedUntil'] !== undefined) {
    const until = record['snoozedUntil']
    if (typeof until !== 'number' || !Number.isFinite(until) || until < 0) return null
    out.snoozedUntil = until
  }
  if ((out.snoozedVersion === undefined) !== (out.snoozedUntil === undefined)) return null
  return out
}

export type PromptGateReason = 'new-version' | 'manual-check' | 'skipped' | 'snoozed' | 'already-prompted'

export interface PromptGateDecision {
  show: boolean
  reason: PromptGateReason
  wasSkipped: boolean
}

export interface UpdatePromptGateDeps {
  load: () => UpdatePromptPreferences
  save: (prefs: UpdatePromptPreferences) => void
  now?: () => number
  snoozeMs?: number
}

/**
 * Decides when the update popup may auto-open:
 * - at most once per version per app session for background checks;
 * - never for a skipped version (until a semver-newer one appears) or while that version is snoozed;
 * - always for an explicit manual "Check for updates".
 * Call `markPrompted` only after the window is actually shown.
 */
export class UpdatePromptGate {
  private readonly prompted = new Set<string>()
  private readonly now: () => number
  private readonly snoozeMs: number

  constructor(private readonly deps: UpdatePromptGateDeps) {
    this.now = deps.now ?? Date.now
    this.snoozeMs = deps.snoozeMs ?? UPDATE_PROMPT_SNOOZE_MS
  }

  private key(version: string): string {
    return normalizeSemver(version) ?? version.trim()
  }

  private read(): UpdatePromptPreferences {
    try {
      return parseUpdatePromptPreferences(this.deps.load()) ?? {}
    } catch {
      return {}
    }
  }

  private write(prefs: UpdatePromptPreferences): void {
    try {
      this.deps.save(prefs)
    } catch {
      /* persistence is best-effort; never break the update flow */
    }
  }

  hasPromptedThisSession(version: string): boolean {
    return this.prompted.has(this.key(version))
  }

  isSkipped(version: string): boolean {
    return isVersionSkipped(version, this.read().skippedVersion)
  }

  evaluate(version: string, opts: { manual: boolean }): PromptGateDecision {
    const prefs = this.read()
    const wasSkipped = isVersionSkipped(version, prefs.skippedVersion)
    if (opts.manual) return { show: true, reason: 'manual-check', wasSkipped }
    if (wasSkipped) return { show: false, reason: 'skipped', wasSkipped: true }
    if (this.hasPromptedThisSession(version)) return { show: false, reason: 'already-prompted', wasSkipped: false }
    if (
      prefs.snoozedVersion &&
      prefs.snoozedUntil !== undefined &&
      isSameVersion(version, prefs.snoozedVersion) &&
      this.now() < prefs.snoozedUntil
    ) {
      return { show: false, reason: 'snoozed', wasSkipped: false }
    }
    return { show: true, reason: 'new-version', wasSkipped: false }
  }

  markPrompted(version: string): void {
    this.prompted.add(this.key(version))
  }

  /** "Remind me later" (also used when the window is closed via X): snooze this version; unskip if it was skipped. */
  remindLater(version: string): void {
    const normalized = this.key(version)
    this.prompted.add(normalized)
    const prefs = this.read()
    const next: UpdatePromptPreferences = {
      ...prefs,
      snoozedVersion: normalized,
      snoozedUntil: this.now() + this.snoozeMs
    }
    if (isSameVersion(normalized, prefs.skippedVersion)) delete next.skippedVersion
    this.write(next)
  }

  /** "Skip this version": suppress this exact version and older ones until something newer ships. */
  skipVersion(version: string): void {
    const normalized = this.key(version)
    this.prompted.add(normalized)
    const prefs = this.read()
    const next: UpdatePromptPreferences = { ...prefs, skippedVersion: normalized }
    if (isSameVersion(normalized, prefs.snoozedVersion)) {
      delete next.snoozedVersion
      delete next.snoozedUntil
    }
    this.write(next)
  }

  /** Clear a skip entry for `version` (e.g. when the user chooses to install it). */
  clearSkip(version: string): void {
    const prefs = this.read()
    if (!isSameVersion(version, prefs.skippedVersion)) return
    const next = { ...prefs }
    delete next.skippedVersion
    this.write(next)
  }
}
