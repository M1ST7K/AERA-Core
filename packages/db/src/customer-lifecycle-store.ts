import { assertMarketingEmailEnqueue } from '@aera/domain'
import type {
  MarketingEmailDelivery,
  FeedbackResponse,
  HealthFactor,
  LifecycleEffect,
  LifecycleResource,
  LifecycleSegment,
  LifecycleSubject,
  LifecycleTicket,
  PortalGrant,
  ProviderEvent,
  SegmentMember,
  SegmentRule,
  TicketMessage,
} from '@aera/domain'
import type { CustomerLifecycleRepository } from '@aera/ingestion'
import { type AnyColumn, and, eq } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as s from './schema'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function strings(value: unknown): string[] | null {
  if (value === null || value === undefined) return null
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return null
  return value
}

function resourceFrom(row: typeof s.lifecycleResources.$inferSelect): LifecycleResource {
  return {
    id: row.id,
    kind: row.kind as LifecycleResource['kind'],
    name: row.name,
    status: row.status,
    updatedAt: iso(row.updatedAt),
    formId: row.formId,
    parentId: row.parentId,
    variantKey: row.variantKey,
    goal: row.goal,
    budgetMinor: row.budgetMinor,
    currency: row.currency,
    channel: row.channel,
    skill: row.skill,
    capacity: row.capacity,
    durationSeconds: row.durationSeconds,
    body: row.body,
    tokens: strings(row.tokens),
    assets: strings(row.assets),
    periodStart: isoOrNull(row.periodStart),
    periodEnd: isoOrNull(row.periodEnd),
    coverageBps: row.coverageBps,
    source: row.source,
    publishState: row.publishState as LifecycleResource['publishState'],
  }
}

export function drizzleLifecycle(
  db: AeraDatabase,
  workspaceId: string,
): CustomerLifecycleRepository {
  const W = (table: { workspaceId: AnyColumn }) => eq(table.workspaceId, workspaceId)
  return {
    async getEmailAudience(resourceId) {
      const [row] = await db
        .select()
        .from(s.lifecycleEmailAudiences)
        .where(
          and(W(s.lifecycleEmailAudiences), eq(s.lifecycleEmailAudiences.resourceId, resourceId)),
        )
        .limit(1)
      return row
        ? { resourceId: row.resourceId, contactIds: row.contactIds, updatedAt: iso(row.updatedAt) }
        : undefined
    },
    async saveEmailAudience(row) {
      await db
        .insert(s.lifecycleEmailAudiences)
        .values({ ...row, workspaceId })
        .onConflictDoUpdate({
          target: [s.lifecycleEmailAudiences.workspaceId, s.lifecycleEmailAudiences.resourceId],
          set: { contactIds: row.contactIds, updatedAt: row.updatedAt },
        })
    },
    async enqueueEmail(effect, deliveries) {
      assertMarketingEmailEnqueue(effect, deliveries)
      return db.transaction(async (tx) => {
        const inserted = await tx
          .insert(s.lifecycleEffects)
          .values({ ...effect, workspaceId })
          .onConflictDoNothing({
            target: [s.lifecycleEffects.workspaceId, s.lifecycleEffects.idempotencyKey],
          })
          .returning({ id: s.lifecycleEffects.id })
        if (!inserted.length) {
          const [row] = await tx
            .select()
            .from(s.lifecycleEffects)
            .where(
              and(
                W(s.lifecycleEffects),
                eq(s.lifecycleEffects.idempotencyKey, effect.idempotencyKey),
              ),
            )
            .limit(1)
          if (!row) throw new Error('Email enqueue conflict without effect')
          return {
            ...row,
            status: row.status as LifecycleEffect['status'],
            action: row.action as LifecycleEffect['action'],
            confirmation: row.confirmation as LifecycleEffect['confirmation'],
            createdAt: iso(row.createdAt),
          }
        }
        if (deliveries.length)
          await tx
            .insert(s.lifecycleEmailDeliveries)
            .values(deliveries.map((row) => ({ ...row, workspaceId })))
        return effect
      })
    },
    async listEmailDeliveries(effectId) {
      const rows = await db
        .select()
        .from(s.lifecycleEmailDeliveries)
        .where(
          and(W(s.lifecycleEmailDeliveries), eq(s.lifecycleEmailDeliveries.effectId, effectId)),
        )
      return rows.map((row) => ({
        ...row,
        status: row.status as MarketingEmailDelivery['status'],
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt),
      }))
    },
    async listSubjects() {
      const rows = await db.select().from(s.lifecycleSubjects).where(W(s.lifecycleSubjects))
      return rows.map((row) => ({
        id: row.id,
        displayName: row.displayName,
        attributes: (row.attributes ?? {}) as Record<string, string>,
        updatedAt: iso(row.updatedAt),
      }))
    },
    async saveSubject(row: LifecycleSubject) {
      await db
        .insert(s.lifecycleSubjects)
        .values({
          id: row.id,
          workspaceId,
          displayName: row.displayName,
          attributes: row.attributes,
          updatedAt: row.updatedAt,
        })
        .onConflictDoUpdate({
          target: s.lifecycleSubjects.id,
          set: {
            displayName: row.displayName,
            attributes: row.attributes,
            updatedAt: row.updatedAt,
          },
        })
    },
    async listSegments() {
      const rows = await db.select().from(s.lifecycleSegments).where(W(s.lifecycleSegments))
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        mode: row.mode as LifecycleSegment['mode'],
        rules: (row.rules as SegmentRule | null) ?? null,
        updatedAt: iso(row.updatedAt),
      }))
    },
    async saveSegment(row: LifecycleSegment) {
      await db
        .insert(s.lifecycleSegments)
        .values({
          id: row.id,
          workspaceId,
          name: row.name,
          mode: row.mode,
          rules: row.rules,
          updatedAt: row.updatedAt,
        })
        .onConflictDoUpdate({
          target: s.lifecycleSegments.id,
          set: { name: row.name, mode: row.mode, rules: row.rules, updatedAt: row.updatedAt },
        })
    },
    async listMembers(segmentId) {
      const rows = await db
        .select()
        .from(s.lifecycleSegmentMembers)
        .where(
          and(W(s.lifecycleSegmentMembers), eq(s.lifecycleSegmentMembers.segmentId, segmentId)),
        )
      return rows.map((row) => ({
        segmentId: row.segmentId,
        subjectId: row.subjectId,
        ruleId: row.ruleId,
        evaluatedAt: iso(row.evaluatedAt),
      }))
    },
    async replaceMembers(segmentId, members: SegmentMember[]) {
      await db
        .delete(s.lifecycleSegmentMembers)
        .where(
          and(W(s.lifecycleSegmentMembers), eq(s.lifecycleSegmentMembers.segmentId, segmentId)),
        )
      if (members.length === 0) return
      await db.insert(s.lifecycleSegmentMembers).values(
        members.map((member) => ({
          workspaceId,
          segmentId,
          subjectId: member.subjectId,
          ruleId: member.ruleId,
          evaluatedAt: member.evaluatedAt,
        })),
      )
    },
    async addMember(member) {
      await db
        .insert(s.lifecycleSegmentMembers)
        .values({
          workspaceId,
          segmentId: member.segmentId,
          subjectId: member.subjectId,
          ruleId: member.ruleId,
          evaluatedAt: member.evaluatedAt,
        })
        .onConflictDoUpdate({
          target: [
            s.lifecycleSegmentMembers.workspaceId,
            s.lifecycleSegmentMembers.segmentId,
            s.lifecycleSegmentMembers.subjectId,
          ],
          set: { ruleId: member.ruleId, evaluatedAt: member.evaluatedAt },
        })
    },
    async listResources() {
      const rows = await db.select().from(s.lifecycleResources).where(W(s.lifecycleResources))
      return rows.map(resourceFrom)
    },
    async getResource(id) {
      const [row] = await db
        .select()
        .from(s.lifecycleResources)
        .where(and(W(s.lifecycleResources), eq(s.lifecycleResources.id, id)))
        .limit(1)
      return row ? resourceFrom(row) : undefined
    },
    async saveResource(row) {
      const values = {
        id: row.id,
        workspaceId,
        kind: row.kind,
        name: row.name,
        status: row.status,
        updatedAt: row.updatedAt,
        formId: row.formId,
        parentId: row.parentId,
        variantKey: row.variantKey,
        goal: row.goal,
        budgetMinor: row.budgetMinor,
        currency: row.currency,
        channel: row.channel,
        skill: row.skill,
        capacity: row.capacity,
        durationSeconds: row.durationSeconds,
        body: row.body,
        tokens: row.tokens,
        assets: row.assets,
        periodStart: row.periodStart,
        periodEnd: row.periodEnd,
        coverageBps: row.coverageBps,
        source: row.source,
        publishState: row.publishState,
      }
      await db.insert(s.lifecycleResources).values(values).onConflictDoUpdate({
        target: s.lifecycleResources.id,
        set: values,
      })
    },
    async listTickets() {
      const rows = await db.select().from(s.lifecycleTickets).where(W(s.lifecycleTickets))
      return rows.map((row) => ({
        id: row.id,
        subject: row.subject,
        status: row.status,
        channel: row.channel,
        customerId: row.customerId,
        assigneeId: row.assigneeId,
        skill: row.skill,
        openedAt: iso(row.openedAt),
        dueAt: isoOrNull(row.dueAt),
        closedAt: isoOrNull(row.closedAt),
      }))
    },
    async saveTicket(row: LifecycleTicket) {
      const values = { ...row, workspaceId }
      await db.insert(s.lifecycleTickets).values(values).onConflictDoUpdate({
        target: s.lifecycleTickets.id,
        set: values,
      })
    },
    async listMessages(ticketId) {
      const rows = await db
        .select()
        .from(s.lifecycleTicketMessages)
        .where(and(W(s.lifecycleTicketMessages), eq(s.lifecycleTicketMessages.ticketId, ticketId)))
      return rows.map((row) => ({
        id: row.id,
        ticketId: row.ticketId,
        channel: row.channel,
        body: row.body,
        at: iso(row.at),
      }))
    },
    async saveMessage(row: TicketMessage) {
      await db.insert(s.lifecycleTicketMessages).values({ ...row, workspaceId })
    },
    async listFeedback() {
      const rows = await db.select().from(s.lifecycleFeedback).where(W(s.lifecycleFeedback))
      return rows.map((row) => ({
        id: row.id,
        kind: row.kind as FeedbackResponse['kind'],
        score: row.score,
        ticketId: row.ticketId,
        subjectId: row.subjectId,
        respondedAt: iso(row.respondedAt),
      }))
    },
    async saveFeedback(row: FeedbackResponse) {
      await db.insert(s.lifecycleFeedback).values({ ...row, workspaceId })
    },
    async listHealth(subjectId) {
      const rows = await db
        .select()
        .from(s.lifecycleHealthFactors)
        .where(
          subjectId
            ? and(W(s.lifecycleHealthFactors), eq(s.lifecycleHealthFactors.subjectId, subjectId))
            : W(s.lifecycleHealthFactors),
        )
      return rows.map((row) => ({
        id: row.id,
        subjectId: row.subjectId,
        factor: row.factor,
        evidence: row.evidence,
        weight: row.weight,
        recordedAt: iso(row.recordedAt),
      }))
    },
    async saveHealth(row: HealthFactor) {
      await db.insert(s.lifecycleHealthFactors).values({ ...row, workspaceId })
    },
    async listEffects(resourceId) {
      const rows = await db
        .select()
        .from(s.lifecycleEffects)
        .where(
          resourceId
            ? and(W(s.lifecycleEffects), eq(s.lifecycleEffects.resourceId, resourceId))
            : W(s.lifecycleEffects),
        )
      return rows.map((row) => ({
        id: row.id,
        resourceId: row.resourceId,
        action: row.action as LifecycleEffect['action'],
        idempotencyKey: row.idempotencyKey,
        status: row.status as LifecycleEffect['status'],
        confirmation: row.confirmation as LifecycleEffect['confirmation'],
        actorId: row.actorId,
        auditId: row.auditId,
        providerEventId: row.providerEventId,
        createdAt: iso(row.createdAt),
      }))
    },
    async findEffect(idempotencyKey) {
      const [row] = await db
        .select()
        .from(s.lifecycleEffects)
        .where(and(W(s.lifecycleEffects), eq(s.lifecycleEffects.idempotencyKey, idempotencyKey)))
        .limit(1)
      if (!row) return undefined
      return {
        id: row.id,
        resourceId: row.resourceId,
        action: row.action as LifecycleEffect['action'],
        idempotencyKey: row.idempotencyKey,
        status: row.status as LifecycleEffect['status'],
        confirmation: row.confirmation as LifecycleEffect['confirmation'],
        actorId: row.actorId,
        auditId: row.auditId,
        providerEventId: row.providerEventId,
        createdAt: iso(row.createdAt),
      }
    },
    async saveEffect(row: LifecycleEffect) {
      await db
        .insert(s.lifecycleEffects)
        .values({ ...row, workspaceId })
        .onConflictDoNothing({
          target: [s.lifecycleEffects.workspaceId, s.lifecycleEffects.idempotencyKey],
        })
    },
    async listProviderEvents(resourceId) {
      const rows = await db
        .select()
        .from(s.lifecycleProviderEvents)
        .where(
          resourceId
            ? and(
                W(s.lifecycleProviderEvents),
                eq(s.lifecycleProviderEvents.resourceId, resourceId),
              )
            : W(s.lifecycleProviderEvents),
        )
      return rows.map((row) => ({
        id: row.id,
        resourceId: row.resourceId,
        kind: row.kind as ProviderEvent['kind'],
        amountMinor: row.amountMinor,
        currency: row.currency,
        occurredAt: iso(row.occurredAt),
      }))
    },
    async saveProviderEvent(row: ProviderEvent) {
      await db.insert(s.lifecycleProviderEvents).values({ ...row, workspaceId })
    },
    async savePortalGrant(row: PortalGrant) {
      await db.insert(s.lifecyclePortalGrants).values({ ...row, workspaceId })
    },
    async listPublishedArticles() {
      const rows = await db
        .select()
        .from(s.lifecycleResources)
        .where(
          and(
            W(s.lifecycleResources),
            eq(s.lifecycleResources.kind, 'article'),
            eq(s.lifecycleResources.publishState, 'published'),
          ),
        )
      return rows.map(resourceFrom)
    },
  }
}

export async function findLifecyclePortal(db: AeraDatabase, tokenHash: string) {
  const [row] = await db
    .select()
    .from(s.lifecyclePortalGrants)
    .where(eq(s.lifecyclePortalGrants.tokenHash, tokenHash))
    .limit(1)
  if (!row) return undefined
  return {
    workspaceId: row.workspaceId,
    customerId: row.customerId,
    expiresAt: iso(row.expiresAt),
  }
}
