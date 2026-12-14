/** FNV-1a hash, base36 — stable message ids without a crypto dependency. */
export function orcaHash(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

export function orcaHistoryHash(
  sessionId: string | undefined,
  role: 'user' | 'assistant',
  text: string
): string {
  return orcaHash(`${sessionId ?? ''}|${role}|${text}`)
}
