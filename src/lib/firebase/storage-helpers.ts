/**
 * Pure helper utilities for storage configuration sanitization and error handling.
 * Kept framework-agnostic so both runtime storage and unit tests can import it.
 */

function stripMatchingQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1).trim()
  }
  return value
}

export function sanitizeEnvValue(raw: string | undefined): string {
  if (!raw) return ''
  const firstLine = raw
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!firstLine) return ''

  // Strip surrounding quotes first (handles quoted strings with trailing inline comments),
  // then strip accidental `.env` `# comment` tails, then any remaining matching quotes.
  const unquoted = stripMatchingQuotes(firstLine)
  const withoutComment = unquoted.split(/\s+#/)[0].trim()
  return stripMatchingQuotes(withoutComment)
}

export function sanitizeHeaderSecret(raw: string | undefined): string {
  const cleaned = sanitizeEnvValue(raw)
  if (!cleaned) return ''
  // API keys / JWT tokens never contain whitespace or control chars; remove any leftovers
  // so Node Fetch Headers.set() never rejects the Authorization/apikey header.
  return cleaned.replace(/[\x00-\x1F\x7F\s]+/g, '')
}

export function sanitizeBaseUrl(raw: string | undefined): string {
  return sanitizeEnvValue(raw).replace(/\/+$/, '')
}

export function isBucketMissingError(error: unknown): boolean {
  if (!error) return false
  const anyErr = error as { code?: unknown; status?: unknown; message?: unknown }
  if (anyErr.code === 404 || anyErr.status === 404) return true
  const msg = error instanceof Error ? error.message : String(error)
  const lower = msg.toLowerCase()
  return (
    lower.includes('specified bucket does not exist') ||
    (lower.includes('404') && lower.includes('notfound'))
  )
}

export function formatStorageUploadFailure(
  firebaseError: unknown,
  supabaseError: unknown
): string {
  const sbMsg =
    supabaseError instanceof Error ? supabaseError.message : String(supabaseError)
  if (!firebaseError) {
    return `Upload failed: ${sbMsg}`
  }
  const fbMsg =
    firebaseError instanceof Error ? firebaseError.message : String(firebaseError)
  return `Upload failed (Supabase: ${sbMsg}; Firebase: ${fbMsg})`
}
