/** Blueprint §28. Only deterministic methods; no probabilistic matching in MVP. */
export const IDENTITY_METHODS = [
  'exact_external_id',
  'aera_lead_id',
  'purchase_id',
  'analytics_client_id',
  'click_id',
  'verified_form_mapping',
  'provider_relationship',
  'controlled_contact_fallback',
  'manual_resolution',
] as const
export type IdentityMethod = (typeof IDENTITY_METHODS)[number]

export type IdentityLink = {
  workspaceId: string
  leftId: string
  rightId: string
  method: IdentityMethod
  /** Deterministic methods are always 1. Kept explicit for auditability. */
  confidence: 1
  sourceConnectionId: string | null
  createdAt: string
}

export const BUSINESS_GRAPH_RELATIONS = [
  'same_business_outcome',
  'customer_owns_outcome',
  'lead_progressed_to_outcome',
  'session_generated_lead',
  'session_influenced_outcome',
  'outcome_settled_by_payment',
] as const
export type BusinessGraphRelation = (typeof BUSINESS_GRAPH_RELATIONS)[number]

/** Persisted, deterministic edge between canonical records. No inferred/probabilistic edges. */
export type BusinessGraphEdge = {
  workspaceId: string
  fromRecordId: string
  toRecordId: string
  relationType: BusinessGraphRelation
  sourceConnectionId: string | null
  attributionMethod: IdentityMethod
  confidence: 1
  validFrom: string
  validTo: string | null
  calculatedAt: string
}

/** Blueprint §30. */
export const ATTRIBUTION_CLASSES = [
  'VERIFIED_DIRECT_LINK',
  'VERIFIED_PROVIDER_LINK',
  'ATTRIBUTED_IDENTIFIER_LINK',
  'CONTROLLED_FALLBACK',
  'UNATTRIBUTED',
] as const
export type AttributionClass = (typeof ATTRIBUTION_CLASSES)[number]

export function attributionClassForMethod(method: IdentityMethod): AttributionClass {
  switch (method) {
    case 'aera_lead_id':
    case 'verified_form_mapping':
      return 'VERIFIED_DIRECT_LINK'
    case 'provider_relationship':
    case 'exact_external_id':
      return 'VERIFIED_PROVIDER_LINK'
    case 'analytics_client_id':
    case 'click_id':
    case 'purchase_id':
      return 'ATTRIBUTED_IDENTIFIER_LINK'
    case 'controlled_contact_fallback':
    case 'manual_resolution':
      return 'CONTROLLED_FALLBACK'
  }
}

/** Weakest link in a chain determines the chain's class. */
const CLASS_STRENGTH: Record<AttributionClass, number> = {
  VERIFIED_DIRECT_LINK: 4,
  VERIFIED_PROVIDER_LINK: 3,
  ATTRIBUTED_IDENTIFIER_LINK: 2,
  CONTROLLED_FALLBACK: 1,
  UNATTRIBUTED: 0,
}

export function weakestClass(classes: readonly AttributionClass[]): AttributionClass {
  if (classes.length === 0) return 'UNATTRIBUTED'
  return classes.reduce((weakest, c) => (CLASS_STRENGTH[c] < CLASS_STRENGTH[weakest] ? c : weakest))
}
