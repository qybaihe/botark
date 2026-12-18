import type { Cookie, CookiesSetDetails } from 'electron'
import { isGoogleSigningCookie } from './googleFirstPartyAuth'

const cookieNamePattern = /^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/
const cookieValuePattern = /^[\x20-\x3a\x3c-\x7e]*$/

interface CookieInput {
  name: string
  value: string
  domain?: unknown
  path?: unknown
  secure?: unknown
  httpOnly?: unknown
  hostOnly?: unknown
  sameSite?: unknown
  expirationDate?: unknown
  expires?: unknown
  session?: unknown
}

export interface GoogleCookieImportOptions {
  targetOrigin: string
  cookieOrigins: readonly string[]
  allowedCurlOrigins?: readonly string[]
  invalidInputMessage: string
  wrongOriginMessage: string
  missingSigningCookieMessage: string
  invalidJsonMessage?: string
  authUserFromUrl?: (url: string) => string | undefined
  parseAuthUserHeader?: (value: string) => string | undefined
  onError: (message: string) => Error
}

export function parseCookieHeader(header: string): CookieInput[] {
  return header.replace(/^Cookie:[ \t]*/i, '').split(';').flatMap((pair) => {
    const delimiter = pair.indexOf('=')
    if (delimiter < 1) return []
    return [{ name: pair.slice(0, delimiter).trim(), value: pair.slice(delimiter + 1).trim() }]
  })
}

export function splitCurlArguments(source: string): string[] {
  // DevTools wraps Windows arguments in ^" and uses ^ for metacharacters
  // and line continuations. Parse the copied text without invoking a shell.
  const isCmd = /\^["\r\n]/.test(source) || /^curl\.exe[ \t]+"/i.test(source)
  const command = isCmd
    ? source.replace(/\^(?:\r?\n|([^\r\n]))/g, (_match, char?: string) => char ?? '')
    : source.replace(/\\\r?\n/g, '')
  const parts = isCmd
    ? /"((?:[^"]|"")*)"|[^\s"]+/g
    : /\$'((?:[^'\\]|\\.)*)'|'([^']*)'|"((?:[^"\\]|\\.)*)"|(\\.)|[^\s'"\\]+/g

  const args: string[] = []
  let end = -1
  for (const match of command.matchAll(parts)) {
    const [text, escaped, singleQuoted, doubleQuoted, bareEscape] = match
    let value = text
    if (isCmd && escaped !== undefined) {
      value = escaped.replace(/""/g, '"').replace(/\\\\/g, '\\')
    } else if (!isCmd) {
      value = singleQuoted ?? doubleQuoted?.replace(/\\(["\\$])/g, '$1') ?? bareEscape?.slice(1) ?? text
      if (escaped !== undefined) {
        value = escaped.replace(/\\(?:u([0-9a-f]{4})|([\\'nr]))/gi, (_match, hex?: string, char?: string) =>
          hex ? String.fromCharCode(Number.parseInt(hex, 16)) : char === 'n' ? '\n' : char === 'r' ? '\r' : char ?? ''
        )
      }
    }
    if (match.index === end) args[args.length - 1] += value
    else args.push(value)
    end = match.index + text.length
  }
  return args
}

function parseCurl(input: string, options: GoogleCookieImportOptions): { cookies: CookieInput[]; authUser?: string; host: string } {
  const args = splitCurlArguments(input).slice(1)
  const cookies: CookieInput[] = []
  let target = ''
  let authUser: string | undefined

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (/^https?:\/\//i.test(arg)) {
      target ||= arg
      continue
    }
    const equals = arg.indexOf('=')
    const option = equals < 0 ? arg : arg.slice(0, equals)
    const takesValue = /^(?:-H|--header|-b|--cookie|--url|-X|--request|-A|--user-agent|-e|--referer|-d|--data(?:-raw|-binary|-ascii|-urlencode)?)$/
    if (!takesValue.test(option)) continue
    const value = equals < 0 ? args[++i] ?? '' : arg.slice(equals + 1)
    const isHeader = option === '-H' || option === '--header'
    if (option === '--url') target = value
    else if (option === '-b' || option === '--cookie' || (isHeader && /^Cookie:/i.test(value))) {
      cookies.push(...parseCookieHeader(value))
    } else if (isHeader && /^X-Goog-AuthUser:/i.test(value)) {
      authUser = options.parseAuthUserHeader?.(value.slice(value.indexOf(':') + 1).trim())
    }
  }

  let url: URL
  try {
    url = new URL(target)
  } catch {
    throw options.onError(options.invalidInputMessage)
  }
  const allowed = options.allowedCurlOrigins ?? options.cookieOrigins
  if (!allowed.some((origin) => origin === url.origin)) {
    throw options.onError(options.wrongOriginMessage)
  }
  return {
    cookies,
    authUser: authUser ?? options.authUserFromUrl?.(url.href),
    host: url.hostname
  }
}

function parseCookieJson(input: string, options: GoogleCookieImportOptions): { cookies: CookieInput[]; hasMetadata: boolean } {
  let raw: unknown
  try {
    raw = JSON.parse(input)
  } catch {
    throw options.onError(options.invalidJsonMessage ?? 'Cookie JSON 格式无效。')
  }
  if (Array.isArray(raw)) {
    const cookies = raw.filter((cookie): cookie is CookieInput =>
      Boolean(cookie && typeof cookie === 'object' && typeof cookie.name === 'string' && typeof cookie.value === 'string')
    )
    return { cookies, hasMetadata: true }
  }
  if (!raw || typeof raw !== 'object') throw options.onError(options.invalidInputMessage)
  if ('cookieHeader' in raw && typeof raw.cookieHeader === 'string') {
    return { cookies: parseCookieHeader(raw.cookieHeader), hasMetadata: false }
  }
  const cookies = Object.entries(raw).flatMap(([name, value]) =>
    typeof value === 'string' ? [{ name, value }] : []
  )
  return { cookies, hasMetadata: false }
}

export function googleCookieIdentity(cookie: CookiesSetDetails): string {
  return JSON.stringify([cookie.domain ?? new URL(cookie.url).hostname, cookie.path, cookie.name])
}

function parseRequestHeadersBlock(
  input: string,
  options: GoogleCookieImportOptions
): { cookies: CookieInput[]; authUser?: string } | undefined {
  if (!input.includes('\n')) return undefined
  const cookies: CookieInput[] = []
  let authUser: string | undefined
  for (const line of input.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9-]+):[ \t]*(.*)$/.exec(line.trim())
    if (!match) continue
    const name = match[1]!.toLowerCase()
    const value = match[2]!.trim()
    if (name === 'cookie') cookies.push(...parseCookieHeader(value))
    else if (name === 'x-goog-authuser') authUser = options.parseAuthUserHeader?.(value)
  }
  return cookies.length > 0 ? { cookies, authUser } : undefined
}

function normalizeExportedExpiry(cookie: CookieInput): number | undefined {
  if (cookie.session === true) return undefined
  const raw = cookie.expirationDate ?? cookie.expires
  if (typeof raw === 'number') {
    return raw > 1e11 ? Math.floor(raw / 1000) : raw
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000)
  }
  return undefined
}

export function isGoogleCookieDomainForOrigins(host: string, cookieOrigins: readonly string[]): boolean {
  return (host === 'google.com' || host.endsWith('.google.com')) &&
    cookieOrigins.some((origin) => {
      const cookieHost = new URL(origin).hostname
      return cookieHost === host || cookieHost.endsWith('.' + host)
    })
}

export function parseGoogleCookieCredentials(
  rawInput: string,
  options: GoogleCookieImportOptions,
  now = Date.now() / 1000
): { cookies: CookiesSetDetails[]; authUser?: string } {
  const input = rawInput.trim()
  if (!input) throw options.onError(options.invalidInputMessage)

  const defaultHost = new URL(options.targetOrigin).hostname
  const curl = /^curl(?:\.exe)?\s/i.test(input) ? parseCurl(input, options) : undefined
  const json = !curl && (input.startsWith('[') || input.startsWith('{')) ? parseCookieJson(input, options) : undefined
  const headerBlock = !curl && !json ? parseRequestHeadersBlock(input, options) : undefined
  const parsed = curl?.cookies ?? json?.cookies ?? headerBlock?.cookies ?? parseCookieHeader(input)
  const cookies = new Map<string, CookiesSetDetails>()

  for (const cookie of parsed) {
    if (!cookieNamePattern.test(cookie.name) || !cookieValuePattern.test(cookie.value)) continue
    if (cookie.domain !== undefined && typeof cookie.domain !== 'string') continue
    const domain = cookie.domain?.trim().toLowerCase()
    const hostPrefix = cookie.name.startsWith('__Host-')
    const host = domain?.replace(/^\./, '') ??
      (hostPrefix ? curl?.host ?? (cookie.name === '__Host-GAPS' ? 'accounts.google.com' : defaultHost) : 'google.com')
    if (!isGoogleCookieDomainForOrigins(host, options.cookieOrigins)) continue
    const hostOnly = hostPrefix || cookie.hostOnly === true || (domain !== undefined && !domain.startsWith('.') && cookie.hostOnly !== false)
    const path = !hostPrefix && typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/'
    const expirationDate = json?.hasMetadata ? normalizeExportedExpiry(cookie) : Math.floor(now) + 30 * 86400
    if (expirationDate !== undefined && (!Number.isFinite(expirationDate) || expirationDate <= now)) continue

    const sameSite = cookie.sameSite === 'none' || cookie.sameSite === 'no_restriction' || (!json?.hasMetadata && cookie.sameSite === undefined)
      ? 'no_restriction'
      : cookie.sameSite === 'strict' || cookie.sameSite === 'unspecified' ? cookie.sameSite
        : 'lax'
    const normalizedDomain = hostOnly ? undefined : '.' + host
    const signingCookie = isGoogleSigningCookie(cookie.name)
    const url = new URL('https://' + host)
    url.pathname = path
    const details = {
      url: url.href,
      domain: normalizedDomain,
      name: cookie.name,
      value: cookie.value,
      path,
      secure: hostPrefix || cookie.name.startsWith('__Secure-') || sameSite === 'no_restriction' || cookie.secure !== false,
      httpOnly: signingCookie ? false : cookie.httpOnly !== false,
      sameSite,
      expirationDate
    } satisfies CookiesSetDetails
    const key = googleCookieIdentity(details)
    if (json?.hasMetadata || !cookies.get(key)?.value) cookies.set(key, details)
  }

  const usable = [...cookies.values()]
  if (!usable.some((cookie) => cookie.name && cookie.value && isGoogleSigningCookie(cookie.name))) {
    throw options.onError(options.missingSigningCookieMessage)
  }
  return { cookies: usable, authUser: curl?.authUser ?? headerBlock?.authUser }
}

export function toStoredGoogleCookieDetails(cookie: Cookie & { domain: string }): CookiesSetDetails {
  const host = cookie.domain.replace(/^\./, '')
  const path = cookie.path || '/'
  const url = new URL('https://' + host)
  url.pathname = path
  return {
    url: url.href,
    domain: (cookie.hostOnly ?? !cookie.domain.startsWith('.')) ? undefined : cookie.domain,
    path,
    name: cookie.name,
    value: cookie.value,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    expirationDate: cookie.expirationDate
  }
}
