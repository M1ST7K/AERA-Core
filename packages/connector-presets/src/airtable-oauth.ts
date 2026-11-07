/**
 * Airtable OAuth application registration, kept inside the connector catalog rather than
 * the shared integration runtime. The runtime imports the plain declaration only.
 *
 * Builder Hub OAuth integrations: server-side authorization code with S256 PKCE and HTTP Basic
 * client authentication at the fixed token endpoint. The app requests only read permissions;
 * consent still limits resources to bases selected by each Airtable user.
 */
export const AIRTABLE_OAUTH_APPLICATION = {
  id: 'airtable',
  provider: {
    prefix: 'AIRTABLE',
    authorizeUrl: 'https://airtable.com/oauth2/v1/authorize',
    tokenUrl: 'https://airtable.com/oauth2/v1/token',
    tokenRequest: 'form',
    clientAuth: 'basic',
    pkce: true,
    // Listing bases/tables and reading their records requires these two read scopes only.
    // workspacesAndBases:read is plan-restricted and comments/email scopes are unnecessary.
    scope: 'data.records:read schema.bases:read',
    needsPortal: false,
  },
} as const
