/**
 * The public API origin messenger providers post webhooks to. The first HTTPS origin wins, so
 * production reuses the address already configured for the AERA bots and MCP without a new
 * setting; AERA_INBOX_PUBLIC_BASE_URL overrides it.
 */
export function inboxWebhookOrigin(
  candidates: ReadonlyArray<string | undefined>,
): string | undefined {
  for (const raw of candidates) {
    const value = raw?.trim()
    if (!value) continue
    try {
      const url = new URL(value)
      if (url.protocol === 'https:' && !url.username && !url.password) return url.origin
    } catch {
      // Not a URL; try the next candidate.
    }
  }
  return undefined
}

/** AERA's Meta app for Instagram Direct and Facebook chats; both values or nothing. */
export function inboxMetaConfig(
  env: Record<string, string | undefined>,
): { appSecret: string; verifyToken: string } | undefined {
  const appSecret = env['AERA_META_APP_SECRET']?.trim()
  const verifyToken = env['AERA_META_WEBHOOK_VERIFY_TOKEN']?.trim()
  if (!appSecret || !verifyToken || appSecret.length < 16 || verifyToken.length < 16)
    return undefined
  return { appSecret, verifyToken }
}
