export interface MediaIdentityPart {
  path: string
  name?: string
  imageId?: string
}

const SIGNATURE_PARAMS = new Set([
  'sig',
  'signature',
  'expires',
  'exp',
  'policy',
  'key-pair-id',
  'awsaccesskeyid',
  'googleaccessid',
  'ossaccesskeyid',
  'security-token',
  'x-signature',
  'x-expires',
  'x-token',
  'auth_key',
  'authkey',
  'hdnts',
  'hdnea',
  'q-sign-algorithm',
  'q-ak',
  'q-sign-time',
  'q-key-time',
  'q-header-list',
  'q-url-param-list',
  'q-signature'
])

const SIGNATURE_PARAM_PREFIXES = ['x-amz-', 'x-goog-', 'x-oss-', 'x-cos-', 'x-obs-']

// Stripped only alongside a signature so unsigned URLs keyed by `token` or similar params stay distinct.
const SIGNED_COMPANION_PARAMS = new Set([
  'sv', 'ss', 'srt', 'sp', 'st', 'se', 'spr', 'sip', 'si', 'sr',
  'skoid', 'sktid', 'skt', 'ske', 'sks', 'skv', 'saoid', 'suoid', 'scid', 'ses',
  'rscc', 'rscd', 'rsce', 'rscl', 'rsct',
  'token', 'sign', 'timestamp', 'nonce',
  'response-content-disposition', 'response-content-type', 'response-cache-control',
  'response-content-encoding', 'response-content-language', 'response-expires'
])

function isSignatureParam(lowerKey: string): boolean {
  return SIGNATURE_PARAMS.has(lowerKey) || SIGNATURE_PARAM_PREFIXES.some((prefix) => lowerKey.startsWith(prefix))
}

export function stripUrlSignatureParams(raw: string): string {
  if (!/^https?:\/\//i.test(raw) || !raw.includes('?')) return raw
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return raw
  }
  const keys = [...url.searchParams.keys()]
  if (!keys.some((key) => isSignatureParam(key.toLowerCase()))) return raw
  let stripped = false
  for (const key of keys) {
    const lower = key.toLowerCase()
    if (isSignatureParam(lower) || SIGNED_COMPANION_PARAMS.has(lower)) {
      url.searchParams.delete(key)
      stripped = true
    }
  }
  if (!stripped) return raw
  url.searchParams.sort()
  return url.toString()
}

/** Stable card key across signed-URL refreshes; matches by `imageId` or signed-stripped path. */
export function mediaPartIdentity(part: MediaIdentityPart): string {
  const byPath = part.path ? stripUrlSignatureParams(part.path) : ''
  return byPath || (part.imageId ? `id:${part.imageId}` : part.name || 'part')
}

export function isSameMediaPart(a: MediaIdentityPart, b: MediaIdentityPart): boolean {
  if (a.imageId && b.imageId && a.imageId === b.imageId) return true
  return Boolean(a.path && b.path) && stripUrlSignatureParams(a.path) === stripUrlSignatureParams(b.path)
}
