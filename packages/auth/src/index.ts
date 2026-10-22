export * from './types'
export * from './password'
export * from './recovery'
export {
  AuthService as BaseAuthService,
  DEFAULT_ABSOLUTE_TTL_MS,
  DEFAULT_ACCESS_TTL_MS,
  DEFAULT_EMAIL_VERIFICATION_RESEND_MIN_MS,
  DEFAULT_EMAIL_VERIFICATION_TTL_MS,
  DEFAULT_REFRESH_TTL_MS,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PasswordIdentityProvider,
  hashToken,
  isAccountEmail,
  normalizeEmail,
  verificationCodeFromToken,
  type AuthServiceOptions,
  type IdentityProvider,
  type IssuedSession,
  type ResolvedAccess,
  type VerificationEmail,
  type VerificationMailer,
} from './service'
export * from './memory'

import { AuthService as ServiceAuthService } from './service'
import type { AuthSessionContext, RegistrationLegalConsentInput } from './types'

const WEBSITE_LEGAL_CLIENT =
  /^website\/legal\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)\/(\d{4}-\d{2}-\d{2})$/

function consentFromClient(client: string): RegistrationLegalConsentInput | undefined {
  const match = WEBSITE_LEGAL_CLIENT.exec(client)
  if (!match) return undefined
  const [
    ,
    termsVersion,
    privacyVersion,
    personalDataConsentVersion,
    marketingMarker,
    effectiveDate,
  ] = match
  if (
    !termsVersion ||
    !privacyVersion ||
    !personalDataConsentVersion ||
    !marketingMarker ||
    !effectiveDate
  )
    return undefined

  return {
    termsVersion,
    privacyVersion,
    personalDataConsentVersion,
    marketingAccepted: marketingMarker !== 'none',
    marketingConsentVersion: marketingMarker === 'none' ? null : marketingMarker,
    effectiveDate,
    source: 'website_registration',
  }
}

/**
 * Public API composition. The website BFF only emits the legal client marker after validating the
 * mandatory offer/personal-data checkboxes and the exact published document versions. Direct API
 * clients may also provide `legalConsent` explicitly; the service still timestamps acceptance on
 * the server and stores it atomically with the password account.
 */
export class AuthService extends ServiceAuthService {
  override register(
    input: Parameters<ServiceAuthService['register']>[0],
    context: string | AuthSessionContext,
  ): ReturnType<ServiceAuthService['register']> {
    const client = typeof context === 'string' ? context : context.client
    return super.register(
      {
        ...input,
        legalConsent: input.legalConsent ?? consentFromClient(client),
      },
      context,
    )
  }
}
