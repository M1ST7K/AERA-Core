import {
  ASK_MOYSKLAD_NATIVE_FIELDS,
  validAskMoyskladNativeFields,
  type AskMoyskladNativeField,
  type AskMoyskladNativeRow,
} from '@aera/db'
import { moyskladCollection, moyskladPositionsPath } from './moysklad-read'

export const ASK_MOYSKLAD_NATIVE_CONFIRMATION =
  'I_AUTHORIZE_FIRST_PARTY_ASK_MOYSKLAD_NATIVE_FIELDS'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type AskMoyskladNativeConsentBody = {
  fields: AskMoyskladNativeField[]
  expiresAt: string
  confirmation: typeof ASK_MOYSKLAD_NATIVE_CONFIRMATION
}

export function validMoyskladNativeConsentBody(
  value: unknown,
): value is AskMoyskladNativeConsentBody {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  const keys = Object.keys(raw)
  return keys.length === 3 &&
    keys.every((key) => ['fields', 'expiresAt', 'confirmation'].includes(key)) &&
    raw['confirmation'] === ASK_MOYSKLAD_NATIVE_CONFIRMATION &&
    validAskMoyskladNativeFields(raw['fields']) &&
    typeof raw['expiresAt'] === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(raw['expiresAt']) &&
    Number.isFinite(Date.parse(raw['expiresAt']))
}

export type AskMoyskladNativeInspectBody = {
  fields: AskMoyskladNativeField[]
  documentId?: string
}

export function validMoyskladNativeInspectBody(
  collection: string, value: unknown,
): value is AskMoyskladNativeInspectBody {
  if (!moyskladCollection(collection) || !value ||
      typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  const keys = Object.keys(raw)
  if (keys.length < 1 || keys.length > 2 ||
      keys.some((key) => !['fields', 'documentId'].includes(key)) ||
      !validAskMoyskladNativeFields(raw['fields']))
    return false
  if (raw['documentId'] !== undefined &&
      (typeof raw['documentId'] !== 'string' ||
       !UUID.test(raw['documentId']) ||
       !moyskladPositionsPath(collection, raw['documentId']))) return false
  return true
}

/**
 * Independent output projection after SQL/AES-GCM read; a future provider
 * adapter may not smuggle raw JSON, secrets or extra native fields into HTTP.
 */
export function projectMoyskladNativeRow(
  source: AskMoyskladNativeRow,
  args: { connectionId: string; collection: string; providerId: string;
    fields: AskMoyskladNativeField[]; documentId?: string },
): AskMoyskladNativeRow {
  if (source.connectionId !== args.connectionId ||
      source.collection !== args.collection ||
      source.providerId !== args.providerId.toLowerCase() ||
      source.documentId !== (args.documentId?.toLowerCase() ?? null) ||
      source.provenance !== 'encrypted_moysklad_archive' ||
      source.providerPermissionsVerified !== false ||
      source.providerSnapshotComplete !== false ||
      source.modelDisclosureAllowed !== false ||
      source.outputLimitedToFirstPartyOwner !== true ||
      !Number.isFinite(Date.parse(source.storedSeenAt)) ||
      !source.fields || typeof source.fields !== 'object' ||
      Array.isArray(source.fields))
    throw new Error('ASK_NATIVE_MOYSKLAD_PROJECTION_SCOPE_VIOLATION')
  const safe: AskMoyskladNativeRow['fields'] = {}
  const unavailableFields: AskMoyskladNativeField[] = []
  for (const field of args.fields) {
    const raw = source.fields[field]
    const value: string | number | boolean | null =
      typeof raw === 'string' && raw.length > 0 && raw.length <= 256 &&
        !/[\u0000-\u001f\u007f]/.test(raw)
        ? raw : typeof raw === 'number' && Number.isFinite(raw) &&
          Math.abs(raw) <= 1_000_000_000_000_000
          ? raw : typeof raw === 'boolean' ? raw : null
    safe[field] = value
    if (value === null) unavailableFields.push(field)
  }
  return {
    connectionId: args.connectionId,
    collection: args.collection,
    providerId: args.providerId.toLowerCase(),
    documentId: args.documentId?.toLowerCase() ?? null,
    storedSeenAt: new Date(source.storedSeenAt).toISOString(),
    fields: safe, unavailableFields,
    provenance: 'encrypted_moysklad_archive',
    providerPermissionsVerified: false,
    providerSnapshotComplete: false,
    modelDisclosureAllowed: false,
    outputLimitedToFirstPartyOwner: true,
  }
}

export const askNativeMoyskladPublicFieldCatalog = () => ({
  provider: 'moysklad' as const,
  source: 'encrypted_archive_not_live_provider' as const,
  fields: [...ASK_MOYSKLAD_NATIVE_FIELDS],
  grantRequired: true as const,
  explicitArchiveConsentRequired: true as const,
  providerPermissionsVerified: false as const,
  modelDisclosureAllowed: false as const,
})


export type AskMoyskladNativeToolArgs = {
  connectionId: string
  collection: string
  providerId: string
  fields: AskMoyskladNativeField[]
  documentId?: string
}

/** A native record must be selected by fixed resource and UUID, not a URL. */
export function validMoyskladNativeToolArgs(
  value: unknown,
): value is AskMoyskladNativeToolArgs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
  if (keys.length < 4 || keys.length > 5 ||
      keys.some((key) =>
        !['connectionId', 'collection', 'providerId', 'fields', 'documentId'].includes(key)) ||
      typeof obj['connectionId'] !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(obj['connectionId']) ||
      typeof obj['providerId'] !== 'string' || !UUID.test(obj['providerId']) ||
      typeof obj['collection'] !== 'string')
    return false
  return validMoyskladNativeInspectBody(obj['collection'], {
    fields: obj['fields'],
    ...(obj['documentId'] !== undefined ? { documentId: obj['documentId'] } : {}),
  })
}
