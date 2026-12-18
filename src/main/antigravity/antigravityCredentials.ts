import { session as electronSession, type Cookie } from 'electron'
import { createMutex } from '@shared/proxyPool'
import {
  googleCookieIdentity,
  isGoogleCookieDomainForOrigins,
  parseGoogleCookieCredentials,
  toStoredGoogleCookieDetails
} from '../googleCookieImport'
import { parseGoogleAuthUser } from '../googleFirstPartyAuth'
import { partitionForAccount } from '../webContentsViewManager'
import { ANTIGRAVITY_AUTH_USER_HOST, probeAntigravitySession } from './antigravityClient'
import { logAntigravityAuthDiagnostic, summarizeAntigravityCookies } from './antigravityDiagnostics'
import {
  ANTIGRAVITY_COOKIE_ORIGINS,
  ANTIGRAVITY_ORIGIN,
  antigravityAuthUserFromUrl,
  type AntigravityUserProfile
} from './antigravityProtocol'

const invalidInput = '请粘贴 Antigravity 的 Cookie 请求标头、Copy as cURL 命令或 Cookie JSON。'

export class AntigravityCredentialError extends Error {}

export function parseAntigravityCredentials(
  rawInput: string,
  now = Date.now() / 1000
): { cookies: ReturnType<typeof parseGoogleCookieCredentials>['cookies']; authUser?: string } {
  return parseGoogleCookieCredentials(rawInput, {
    targetOrigin: ANTIGRAVITY_ORIGIN,
    cookieOrigins: ANTIGRAVITY_COOKIE_ORIGINS,
    invalidInputMessage: invalidInput,
    wrongOriginMessage: '请从 Antigravity 或其 Google 请求复制 cURL。',
    missingSigningCookieMessage: '缺少有效的 Google 登录 Cookie（SAPISID、__Secure-1PAPISID 或 __Secure-3PAPISID）。请从已登录的 Antigravity 请求重新复制。',
    authUserFromUrl: antigravityAuthUserFromUrl,
    parseAuthUserHeader: parseGoogleAuthUser,
    onError: (message) => new AntigravityCredentialError(message)
  }, now)
}

const credentialLocks = new Map<string, { run: ReturnType<typeof createMutex>; pending: number }>()

export function withAntigravityCredentials<T>(accountId: string, fn: () => Promise<T> | T): Promise<T> {
  let lock = credentialLocks.get(accountId)
  if (!lock) {
    lock = { run: createMutex(), pending: 0 }
    credentialLocks.set(accountId, lock)
  }
  const current = lock
  current.pending++
  return current.run(async () => {
    try {
      return await fn()
    } finally {
      if (--current.pending === 0) credentialLocks.delete(accountId)
    }
  })
}

/** Runs with the account's credential lock held. */
export async function importAntigravityCredentials(accountId: string, rawInput: string): Promise<AntigravityUserProfile> {
  let imported: ReturnType<typeof parseAntigravityCredentials>
  try {
    imported = parseAntigravityCredentials(rawInput)
  } catch (error) {
    logAntigravityAuthDiagnostic({
      stage: 'import-verify',
      outcome: 'invalid-input',
      cookiePresence: summarizeAntigravityCookies([])
    })
    throw error
  }
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const snapshot = async () => (await ses.cookies.get({}))
    .filter((cookie): cookie is Cookie & { domain: string } => {
      const host = cookie.domain?.replace(/^\./, '')
      return Boolean(host && (host === ANTIGRAVITY_AUTH_USER_HOST || isGoogleCookieDomainForOrigins(host, ANTIGRAVITY_COOKIE_ORIGINS)))
    })
    .map(toStoredGoogleCookieDetails)
  const before = await snapshot().catch(() => {
    throw new AntigravityCredentialError('无法读取当前的 Google 会话，请重试。')
  })
  try {
    // Expire the exact domain and path. cookies.remove(url, name) can also remove matching siblings.
    for (const cookie of before) await ses.cookies.set({ ...cookie, expirationDate: 1 })
    for (const cookie of imported.cookies) await ses.cookies.set(cookie)
    const probe = await probeAntigravitySession(accountId, imported.authUser, 'import-verify')
    if (!probe.signedIn) {
      const failure = probe.reason === 'network' ? probe.message : probe.message + ' 请从已登录的 Antigravity 请求重新复制。'
      throw new AntigravityCredentialError(failure)
    }
    await ses.cookies.flushStore()
    return probe.profile
  } catch (error) {
    let restoreFailed = false
    const restore = (details: typeof before[number]) => ses.cookies.set(details).catch(() => { restoreFailed = true })
    try {
      const current = await snapshot()
      const originalKeys = new Set(before.map(googleCookieIdentity))
      for (const cookie of current) {
        if (!originalKeys.has(googleCookieIdentity(cookie))) await restore({ ...cookie, expirationDate: 1 })
      }
    } catch {
      restoreFailed = true
    }
    for (const cookie of before) await restore(cookie)
    await ses.cookies.flushStore().catch(() => { restoreFailed = true })
    if (restoreFailed) throw new AntigravityCredentialError('导入失败，且无法完整恢复之前的 Google Cookie。请重新登录 Antigravity。')
    if (error instanceof AntigravityCredentialError) throw error
    throw new AntigravityCredentialError('无法写入 Antigravity 的 Google Cookie，请重新复制后重试。')
  }
}
