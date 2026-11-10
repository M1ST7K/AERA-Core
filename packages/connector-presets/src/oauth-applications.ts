import { AIRTABLE_OAUTH_APPLICATION } from './airtable-oauth'
import { SHOPIFY_OAUTH_APPLICATION } from './shopify-oauth'
import { PLANFIX_OAUTH_APPLICATION } from './planfix-oauth'
import { INTERCOM_OAUTH_APPLICATION } from './intercom-oauth'

/**
 * Provider-owned declarations for the generic integration runtime.
 * Keep the concrete identifiers and endpoint definitions inside connector packages:
 * adding another OAuth provider must not add an import or literal to the shared runtime.
 */
export const CONNECTOR_OAUTH_APPLICATIONS = {
  [AIRTABLE_OAUTH_APPLICATION.id]: AIRTABLE_OAUTH_APPLICATION.provider,
  [SHOPIFY_OAUTH_APPLICATION.id]: SHOPIFY_OAUTH_APPLICATION.provider,
  [PLANFIX_OAUTH_APPLICATION.id]: PLANFIX_OAUTH_APPLICATION.provider,
  [INTERCOM_OAUTH_APPLICATION.id]: INTERCOM_OAUTH_APPLICATION.provider,
} as const
