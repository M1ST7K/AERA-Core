import { describe, expect, it } from 'vitest'
import {
  MVP_ENTITLEMENTS,
  assertCanAddBusinessConnection,
  connectionKindFor,
  coverageLevel,
  defineCapabilities,
  pickAuthoritative,
  policyFromSuggestions,
  resolveStatus,
  suggestAuthority,
  weakestClass,
  type Connection,
  type MappingProfile,
  type Workspace,
} from './index'

const workspace: Workspace = {
  id: 'ws1',
  name: 'Test',
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru-RU',
  isDemo: true,
  entitlements: MVP_ENTITLEMENTS,
}

function connection(
  id: string,
  position: number,
  caps: Parameters<typeof defineCapabilities>[0],
): Connection {
  return {
    id,
    workspaceId: 'ws1',
    kind: 'business',
    position,
    providerKey: 'same-provider',
    providerVersion: '1',
    displayName: id,
    accountDescriptor: id,
    category: 'other',
    capabilities: defineCapabilities(caps),
    health: { status: 'healthy', errorCount: 0 },
    createdAt: '2026-01-01T00:00:00Z',
  }
}

describe('authority suggestions', () => {
  it('prefers verified-payment capability for paid revenue regardless of position or provider', () => {
    const crm = connection('c1', 1, { opportunities: true, expectedValue: true, customers: true })
    const erp = connection('c2', 2, { orders: true, payments: true, verifiedRevenue: true })
    const suggestions = suggestAuthority([crm, erp])
    const paid = suggestions.find((s) => s.concept === 'paid_revenue')
    expect(paid?.order).toEqual(['c2'])
    const expected = suggestions.find((s) => s.concept === 'expected_value')
    expect(expected?.order).toEqual(['c1'])
  })

  it('picks by policy order and never from connections outside the policy', () => {
    const policy = policyFromSuggestions('ws1', [
      { concept: 'paid_revenue', order: ['c2'], reason: '' },
    ])
    const winner = pickAuthoritative(policy, 'paid_revenue', [
      { connectionId: 'c1', v: 1 },
      { connectionId: 'c2', v: 2 },
    ])
    expect(winner?.v).toBe(2)
    expect(pickAuthoritative(policy, 'paid_revenue', [{ connectionId: 'c1' }])).toBeUndefined()
  })
})

describe('mapping', () => {
  const profile: MappingProfile = {
    id: 'm1',
    workspaceId: 'ws1',
    connectionId: 'c1',
    version: 3,
    createdAt: '2026-01-01T00:00:00Z',
    createdBy: 'u1',
    statusMaps: { order: { PAID: 'committed', DONE: 'completed' } },
    requiredFields: [],
  }

  it('maps known native statuses with version provenance', () => {
    expect(resolveStatus(profile, 'order', 'DONE')).toEqual({
      kind: 'mapped',
      state: 'completed',
      mappingVersion: 3,
    })
  })

  it('maps a Bitrix pipeline-prefixed status by suffix without discarding its raw identity', () => {
    expect(resolveStatus(profile, 'order', 'C12:DONE')).toEqual({
      kind: 'mapped',
      state: 'completed',
      mappingVersion: 3,
    })
    expect(resolveStatus(profile, 'order', 'C12:UNKNOWN')).toMatchObject({
      kind: 'unmapped',
      nativeStatus: 'C12:UNKNOWN',
    })
  })

  it('never guesses unmapped statuses', () => {
    expect(resolveStatus(profile, 'order', 'SOMETHING_NEW').state).toBe('unknown')
    expect(resolveStatus(undefined, 'order', 'DONE').kind).toBe('unmapped')
  })
})

describe('entitlements', () => {
  it('allows up to three business sources and ignores auxiliary sources', () => {
    const existing = [connection('a', 1, {}), connection('b', 2, {})]
    expect(() => assertCanAddBusinessConnection(workspace, existing)).not.toThrow()
    const aux = { ...connection('t', 4, {}), kind: 'auxiliary' as const }
    expect(() => assertCanAddBusinessConnection(workspace, [...existing, aux])).not.toThrow()
    expect(() =>
      assertCanAddBusinessConnection(workspace, [...existing, connection('c', 3, {})]),
    ).toThrow(/limit/)
  })
})

describe('attribution classes and coverage', () => {
  it('uses the weakest link of a chain', () => {
    expect(weakestClass(['VERIFIED_DIRECT_LINK', 'ATTRIBUTED_IDENTIFIER_LINK'])).toBe(
      'ATTRIBUTED_IDENTIFIER_LINK',
    )
    expect(weakestClass([])).toBe('UNATTRIBUTED')
  })

  it('classifies coverage levels per blueprint thresholds', () => {
    expect(coverageLevel(0.8)).toBe('normal')
    expect(coverageLevel(0.79)).toBe('warning')
    expect(coverageLevel(0.49)).toBe('insufficient')
    expect(coverageLevel(null)).toBe('insufficient')
  })
})

describe('connection kind (ADR-004, ADR-018)', () => {
  it('a spend-only source is auxiliary; anything with business entities takes a slot', () => {
    expect(connectionKindFor(defineCapabilities({ adSpend: true, polling: true }))).toBe(
      'auxiliary',
    )
    expect(connectionKindFor(defineCapabilities({ adSpend: true, leads: true }))).toBe('business')
    expect(connectionKindFor(defineCapabilities({ orders: true }))).toBe('business')
    expect(connectionKindFor(defineCapabilities({}))).toBe('business')
  })
})
