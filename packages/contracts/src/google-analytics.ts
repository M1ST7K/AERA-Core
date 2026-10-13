import type { ActivatedSourceDto, ConnectionDto } from './index'

/** Safe account/property descriptors returned after Google OAuth. No credentials are exposed. */
export type GoogleAnalyticsPropertyDto = {
  accountId: string
  accountName: string
  propertyId: string
  propertyName: string
  propertyType: string | null
}

export type GoogleAnalyticsDiscoveryDto = {
  workspaceId: string
  selectionId: string
  expiresAt: string
  properties: GoogleAnalyticsPropertyDto[]
}

/** Desktop browser handoff status. Authorization codes and OAuth credentials never leave the API. */
export type GoogleAnalyticsOAuthStatusDto =
  | { status: 'pending' }
  | { status: 'ready'; discovery: GoogleAnalyticsDiscoveryDto }
  | { status: 'error'; code: string }

export type GoogleAnalyticsSelectRequestDto = {
  selectionId: string
  propertyId: string
}

export type GoogleAnalyticsSelectedDto = {
  workspaceId: string
  source: ConnectionDto & Pick<ActivatedSourceDto, 'jobId' | 'jobState'>
}
