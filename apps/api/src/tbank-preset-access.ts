import { ConnectorError } from '@aera/connector-sdk'
import {
  connectorErrorFromHttp,
  createRestClient,
  type EgressPolicy,
  type RestConfig,
  type RestResource,
  type RestSecrets,
  type RestTransport,
} from '@aera/connector-rest'

const T_BANK_ORIGIN = 'https://business.tbank.ru/openapi'

/**
 * Verify an actual read from the *selected* T-Business account, never just a
 * syntactically valid token or a successful call on a shared API hostname.
 *
 * A statement-only token is sufficient for payment ingestion. A bank-accounts-only
 * token may create a limited source, but the statement remains unavailable and
 * must not contribute any payments to revenue. No write APIs are ever called.
 */
export async function verifyTBankReadableAccess(
  config: RestConfig,
  secrets: RestSecrets,
  options: { policy: EgressPolicy; transport?: RestTransport; now: () => Date },
): Promise<'statement' | 'accounts_only'> {
  const statement = config.resources.find((resource) => resource.key === 'credits')
  const accountNumber = statement?.query['accountNumber']
  if (
    config.template !== 'tbank' ||
    config.baseUrl !== T_BANK_ORIGIN ||
    config.auth.kind !== 'bearer' ||
    statement?.path !== '/api/v1/statement' ||
    !accountNumber ||
    !/^\d{20}$/.test(accountNumber)
  )
    throw new ConnectorError('VALIDATION_FAILED', 'Invalid T-Bank account-bound preset')

  const client = createRestClient({
    config,
    policy: options.policy,
    ...(options.transport ? { transport: options.transport } : {}),
    now: options.now,
  })
  const credentials = secrets as Readonly<Record<string, string>>
  try {
    // First-read proof also checks that T-API supplies a valid operations array.
    await client.fetchPage(statement, credentials, null, undefined, options.now())
    return 'statement'
  } catch (error) {
    const failure = connectorErrorFromHttp(error)
    // A bad token, invalid schema, timeout or malformed request is NOT a partial grant.
    if (failure.code !== 'AUTH_SCOPE_MISSING') throw failure
  }

  // GET /api/v4/bank-accounts uses an independent, narrower read permission.
  // This is a probe only. Account metadata/balances are not mapped to payments.
  const accountsResource: RestResource = {
    key: 'bank_accounts_permission_probe',
    entityType: 'customer',
    path: '/api/v4/bank-accounts',
    query: {},
    responseRoot: '',
    pagination: { kind: 'none' },
    pageSize: 200,
    timeoutMs: 15_000,
    idPath: 'accountNumber',
  }
  const response = await client.request(accountsResource, credentials, null, undefined, options.now())
  if (!Array.isArray(response.body))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Unexpected T-Bank accounts response')
  const selectedAccountIsReadable = response.body.some(
    (account) =>
      account !== null &&
      typeof account === 'object' &&
      !Array.isArray(account) &&
      (account as Record<string, unknown>)['accountNumber'] === accountNumber,
  )
  if (!selectedAccountIsReadable)
    throw new ConnectorError('AUTH_SCOPE_MISSING', 'Selected T-Bank account is not readable')

  return 'accounts_only'
}
