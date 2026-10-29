import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type {
  PaymentCheckDecisionDto,
  PaymentCheckDto,
  PaymentCheckItemDto,
  PaymentCheckOutcomeDto,
  PaymentCheckReason,
} from '@aera/contracts/revenue-control'
import {
  PAYMENT_DECISION_KINDS,
  workspaceRoleHasPermission,
  type CanonicalRecord,
  type PaymentDecision,
  type PaymentDecisionKind,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { toBaseAmount, type Resolution } from '@aera/metrics'
import { analyzeWorkspace, defaultPeriods, type WorkspaceAnalysis } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'

export type PaymentCheckRouteDeps = {
  auth: AuthService
  store: TenantStore
  now?: () => Date
}

const CANDIDATE_LIMIT = 20
const DECISION_LIMIT = 50
/** Outcomes a payment cannot belong to: nobody pays for a lost or cancelled deal. */
const CLOSED_STATES = new Set(['lost', 'cancelled'])

type Outcome = Resolution['outcomes'][number]

function total(payments: Outcome['payments']): number | null {
  let sum = 0
  for (const payment of payments) {
    if (payment.amountBase === null) return null
    sum += payment.amountBase
  }
  return sum
}

/**
 * The payment check: every payment AERA could not settle on its own (no outcome, an amount that
 * differs from the outcome, or an ambiguous outcome), one question each, with the outcome AERA
 * would pick and the reasons it can show. Nothing here guesses: a suggestion for an unmatched
 * payment exists only when exactly one open outcome waits for exactly that amount.
 */
export function projectPaymentCheck(
  analysis: WorkspaceAnalysis,
  decisions: readonly PaymentDecision[],
): PaymentCheckDto {
  const base = analysis.workspace.baseCurrency
  const graph = analysis.input.graph
  const resolution = analysis.current.resolution
  const reconciliation = analysis.current.reconciliation
  const outcomes = new Map(resolution.outcomes.map((outcome) => [outcome.cluster.id, outcome]))
  const byRef = new Map<string, CanonicalRecord>()
  for (const record of graph.records.values())
    byRef.set(
      `${record.connectionId}::${record.source.providerEntityType}::${record.source.providerEntityId}`,
      record,
    )
  const customerOf = (record: CanonicalRecord) => {
    const ref = record.relations.customer
    const target = ref
      ? byRef.get(`${record.connectionId}::${ref.providerEntityType}::${ref.providerEntityId}`)
      : undefined
    return target && !target.deleted ? target : undefined
  }
  const amountOf = (record: CanonicalRecord) => toBaseAmount(record.attributes.amount, base)

  const describe = (outcome: Outcome, paymentId: string): PaymentCheckOutcomeDto => {
    const titled = outcome.cluster.members.find((member) => member.attributes.displayLabel)
    const customer = outcome.cluster.customerIds
      .map((id) => graph.records.get(id))
      .find((record) => record?.attributes.displayLabel)
    return {
      outcomeId: outcome.cluster.id,
      title: titled?.attributes.displayLabel ?? null,
      client: customer?.attributes.displayLabel ?? null,
      expectedMinor: outcome.expectedValueBase,
      paidMinor: total(outcome.payments.filter((payment) => payment.record.id !== paymentId)),
    }
  }
  // Unknown stays unknown: one prior payment without an amount makes the balance unknown too.
  const remaining = (outcome: PaymentCheckOutcomeDto) =>
    outcome.expectedMinor === null || outcome.paidMinor === null
      ? null
      : outcome.expectedMinor - outcome.paidMinor
  // Payments that count as paid after source precedence; a suppressed duplicate is not asked about.
  const counted = new Set(
    [...resolution.payments, ...resolution.refunds].map((payment) => payment.record.id),
  )

  const open: PaymentCheckItemDto[] = []
  for (const item of reconciliation.items) {
    if (item.status === 'matched' || item.decision !== null) continue
    const payment = graph.records.get(item.paymentId)
    // Only money that counts as paid is worth a question: a pending payment, one from a source
    // that is not the paid-revenue authority, or a duplicate another source already counts
    // changes no number on any screen.
    if (!payment || !counted.has(payment.id)) continue
    const amountMinor = amountOf(payment)
    // Another currency without a rate is not counted as paid either; matching cannot fix that.
    if (amountMinor === null) continue
    const linked = item.outcomeId ? outcomes.get(item.outcomeId) : undefined
    const choices = resolution.outcomes
      .filter((outcome) => !CLOSED_STATES.has(outcome.state))
      .map((outcome) => describe(outcome, payment.id))
    // A refund is not an outstanding balance, so amounts suggest nothing for it.
    const exact = item.refund ? [] : choices.filter((choice) => remaining(choice) === amountMinor)
    const suggestion = linked ? describe(linked, payment.id) : exact.length === 1 ? exact[0]! : null
    const reasons: PaymentCheckReason[] = []
    if (suggestion && !item.refund && remaining(suggestion) === amountMinor)
      reasons.push('amount_equal')
    const payer = customerOf(payment)
    if (
      suggestion &&
      payer &&
      outcomes.get(suggestion.outcomeId)?.cluster.customerIds.includes(payer.id)
    )
      reasons.push('same_client')
    const distance = (choice: PaymentCheckOutcomeDto) => {
      const left = remaining(choice)
      return left === null || item.refund ? Number.POSITIVE_INFINITY : Math.abs(left - amountMinor)
    }
    open.push({
      paymentId: payment.id,
      status: item.status,
      amountMinor,
      refund: item.refund,
      occurredAt: payment.occurredAt,
      payer: payer?.attributes.displayLabel ?? null,
      label: payment.attributes.displayLabel ?? null,
      suggestion,
      reasons,
      candidates: choices
        .filter((choice) => choice.outcomeId !== suggestion?.outcomeId)
        .sort(
          (left, right) =>
            distance(left) - distance(right) || left.outcomeId.localeCompare(right.outcomeId),
        )
        .slice(0, CANDIDATE_LIMIT),
    })
  }
  open.sort(
    (left, right) =>
      left.occurredAt.localeCompare(right.occurredAt) ||
      left.paymentId.localeCompare(right.paymentId),
  )

  const recent = [...decisions]
    .filter((decision) => graph.paymentDecisions.has(decision.paymentId))
    .sort((left, right) => right.decidedAt.localeCompare(left.decidedAt))
    .slice(0, DECISION_LIMIT)
    .map((decision): PaymentCheckDecisionDto => {
      const payment = graph.records.get(decision.paymentId)
      return {
        paymentId: decision.paymentId,
        kind: decision.kind,
        outcomeId: decision.outcomeRecordId
          ? (graph.clusterOfRecord.get(decision.outcomeRecordId) ?? null)
          : null,
        amountMinor: payment ? amountOf(payment) : null,
        decidedBy: decision.decidedBy,
        decidedAt: decision.decidedAt,
      }
    })

  return {
    currency: base,
    open,
    openMinor: open.some((item) => item.amountMinor === null)
      ? null
      : open.reduce((sum, item) => sum + (item.amountMinor ?? 0), 0),
    checked: graph.paymentDecisions.size,
    decisions: recent,
  }
}

function isDecisionKind(value: string | undefined): value is PaymentDecisionKind {
  return (PAYMENT_DECISION_KINDS as readonly string[]).includes(value ?? '')
}

async function access(
  c: Context<Env>,
  deps: PaymentCheckRouteDeps,
  permission: WorkspacePermission,
): Promise<{ userId: string; repo: WorkspaceRepository }> {
  const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
  c.set('userId', userId)
  const workspaceId = c.req.param('workspaceId')
  const membership = (await deps.store.listMemberships(userId)).find(
    (candidate) => candidate.workspaceId === workspaceId,
  )
  if (!workspaceId || !membership || membership.status !== 'active')
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  if (!workspaceRoleHasPermission(membership.role, permission))
    throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
  const repo = await deps.store.forWorkspace(workspaceId)
  const workspace = await repo.getWorkspace()
  if ((workspace.status ?? 'active') !== 'active')
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  return { userId, repo }
}

async function analysisAt(repo: WorkspaceRepository, at: Date) {
  const periods = defaultPeriods(at)
  return analyzeWorkspace(repo, { period: periods.period, comparison: periods.comparison, now: at })
}

/** Ask a person about payments AERA could not match, and keep their answers (undo included). */
export function registerPaymentCheckRoutes(app: Hono<Env>, deps: PaymentCheckRouteDeps): void {
  const now = deps.now ?? (() => new Date())

  app.get('/workspaces/:workspaceId/payment-check', async (c) => {
    const { repo } = await access(c, deps, 'records.read')
    const [analysis, decisions] = await Promise.all([
      analysisAt(repo, now()),
      repo.listPaymentDecisions(),
    ])
    return c.json<PaymentCheckDto>(projectPaymentCheck(analysis, decisions))
  })

  app.put('/workspaces/:workspaceId/payment-check/:paymentId', async (c) => {
    const { userId, repo } = await access(c, deps, 'records.write')
    const paymentId = c.req.param('paymentId')
    const body = await jsonObject(c)
    const kind = stringField(body, 'kind', { max: 20 })?.trim()
    const outcomeId = stringField(body, 'outcomeId', { max: 200, optional: true })?.trim()
    if (!isDecisionKind(kind) || (kind === 'linked') !== Boolean(outcomeId))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')

    const at = now()
    const graph = (await analysisAt(repo, at)).input.graph
    const payment = graph.records.get(paymentId)
    if (!payment || payment.canonicalType !== 'payment' || payment.deleted)
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    let outcomeRecordId: string | null = null
    if (kind === 'linked') {
      const cluster = graph.clusters.find((candidate) => candidate.id === outcomeId)
      if (!cluster) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
      outcomeRecordId = cluster.members[0]!.id
    }
    // Confirming means "the automatic match is right"; a payment with no match has nothing to confirm.
    // A manual link is not an automatic match: undo it before confirming what AERA found.
    if (
      kind === 'confirmed' &&
      (!graph.clusterOfRecord.has(paymentId) ||
        graph.paymentDecisions.get(paymentId)?.kind === 'linked')
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')

    const decision: PaymentDecision = {
      workspaceId: repo.workspaceId,
      paymentId,
      kind,
      outcomeRecordId,
      decidedBy: userId,
      decidedAt: at.toISOString(),
    }
    await repo.savePaymentDecision(decision)
    await repo.appendAudit({
      id: `payment_decision:${randomUUID()}`,
      actorId: userId,
      action: 'payment_decision_recorded',
      targetType: 'payment',
      targetId: paymentId,
      at: decision.decidedAt,
      details: { kind, outcomeId: kind === 'linked' ? outcomeId! : null },
    })
    return c.json<PaymentCheckDecisionDto>({
      paymentId,
      kind,
      outcomeId: kind === 'linked' ? outcomeId! : null,
      amountMinor: toBaseAmount(
        payment.attributes.amount,
        (await repo.getWorkspace()).baseCurrency,
      ),
      decidedBy: userId,
      decidedAt: decision.decidedAt,
    })
  })

  app.delete('/workspaces/:workspaceId/payment-check/:paymentId', async (c) => {
    const { userId, repo } = await access(c, deps, 'records.write')
    const paymentId = c.req.param('paymentId')
    if (!(await repo.deletePaymentDecision(paymentId)))
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    await repo.appendAudit({
      id: `payment_decision:${randomUUID()}`,
      actorId: userId,
      action: 'payment_decision_undone',
      targetType: 'payment',
      targetId: paymentId,
      at: now().toISOString(),
      details: {},
    })
    return c.json({ undone: true, paymentId })
  })
}
