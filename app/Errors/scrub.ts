/**
 * Desktop PII and secret scrubbing for BugHQ.
 *
 * Desktop errors and diagnostic reports naturally contain local filesystem
 * paths (`/Users/chris/Library/Caches/...`, `C:\Users\alex\AppData\...`).
 * Stripping the username to `~/` before storing and before fingerprinting
 * accomplishes two things at once:
 *
 *   1. No customer's OS username lands in an issue title, stack, or payload.
 *   2. Two machines hitting the same bug group into one Issue instead of
 *      fragmenting into one issue per user account.
 */

const MACOS_HOME_RE = /\/Users\/[^/\s'"`<>),;:\]]+/g
const LINUX_HOME_RE = /\/home\/[^/\s'"`<>),;:\]]+/g
const WIN_HOME_RE = /[A-Za-z]:\\Users\\[^\\\s'"`<>),;:\]]+/g

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer [redacted]'],
  [/\bbughq_[A-Za-z0-9_-]{8,}\b/g, 'bughq_[redacted]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[redacted-token]'],
  [/\b(LOCALTUNNELS_AUTH_KEY|AUTH_KEY|API_KEY|ACCESS_TOKEN|SECRET_KEY)=([^\s'"`;&]+)/gi, '$1=[redacted]'],
]

const SENSITIVE_KEY_RE = /^(?:password|passwd|secret|token|auth[_-]?key|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|set-cookie|private[_-]?key)$/i

/** Replace OS home directory prefixes with `~` (or `~` on Windows). */
export function scrubHomePaths(text: string): string {
  if (!text)
    return text
  return text
    .replace(MACOS_HOME_RE, '~')
    .replace(LINUX_HOME_RE, '~')
    .replace(WIN_HOME_RE, '~')
}

/** Redact bearer tokens, BugHQ keys, and common secret env assignments. */
export function scrubSecrets(text: string): string {
  if (!text)
    return text
  let out = text
  for (const [pattern, replacement] of SECRET_PATTERNS)
    out = out.replace(pattern, replacement)
  return out
}

/** Scrub both home paths and obvious secrets from free-form desktop text. */
export function scrubDesktopText(text: string): string {
  return scrubSecrets(scrubHomePaths(text))
}

/** Recursively scrub strings and sensitive keys inside structured metadata. */
export function scrubValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined)
    return value
  if (typeof value === 'string')
    return scrubDesktopText(value)
  if (typeof value !== 'object')
    return value
  if (depth >= 6)
    return '[truncated]'
  if (Array.isArray(value))
    return value.slice(0, 100).map(item => scrubValue(item, depth + 1))

  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(key))
      out[key] = '[redacted]'
    else
      out[key] = scrubValue(entry, depth + 1)
  }
  return out
}
