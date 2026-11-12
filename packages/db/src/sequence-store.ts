import { and, asc, count, desc, eq, gte, lte, type SQL } from 'drizzle-orm'
import type { AeraDatabase } from './index'
import { outreachEnrollments, outreachSequences, outreachStepRuns } from './sequence-schema'

export const OUTREACH_STEP_KINDS = ['email', 'task', 'call'] as const
export type OutreachStepKind = (typeof OUTREACH_STEP_KINDS)[number]

export type OutreachStep = {
  id: string
  kind: OutreachStepKind
  /** Days after the previous step (after enrollment for the first one). */
  delayDays: number
  /** Email only; empty means «Re: <first subject>» in the same thread. */
  subject: string | null
  body: string
}

export type SendWindow = { days: number[]; from: string; to: string }

export type OutreachSequence = {
  id: string
  workspaceId: string
  name: string
  status: 'active' | 'paused' | 'archived'
  steps: OutreachStep[]
  stopOnReply: boolean
  stopOnMeeting: boolean
  sendWindow: SendWindow
  createdBy: string
  createdAt: string
  updatedAt: string
}

export type OutreachEnrollmentStatus = 'active' | 'completed' | 'stopped' | 'failed'

export type OutreachEnrollment = {
  id: string
  workspaceId: string
  sequenceId: string
  contactId: string
  dealId: string | null
  email: string
  senderUserId: string
  status: OutreachEnrollmentStatus
  /** replied | meeting | manual | mailbox | bounced | sequence_archived */
  stopReason: string | null
  /** Index of the next step in `steps`. */
  nextStep: number
  nextAt: string | null
  threadMessageId: string | null
  threadSubject: string | null
  lastError: string | null
  createdAt: string
  updatedAt: string
}

export type OutreachStepRun = {
  id: string
  workspaceId: string
  sequenceId: string
  enrollmentId: string
  stepId: string
  kind: OutreachStepKind
  status: 'pending' | 'sent' | 'failed' | 'done'
  senderUserId: string
  mailMessageId: string | null
  taskId: string | null
  error: string | null
  at: string
}

export type EnrollmentQuery = {
  sequenceId?: string
  contactId?: string
  dealId?: string
  limit: number
}

export interface OutreachStore {
  listSequences(workspaceId: string): Promise<OutreachSequence[]>
  getSequence(workspaceId: string, id: string): Promise<OutreachSequence | null>
  saveSequence(sequence: OutreachSequence): Promise<void>
  listEnrollments(workspaceId: string, query: EnrollmentQuery): Promise<OutreachEnrollment[]>
  getEnrollment(workspaceId: string, id: string): Promise<OutreachEnrollment | null>
  activeEnrollment(
    workspaceId: string,
    sequenceId: string,
    contactId: string,
  ): Promise<OutreachEnrollment | null>
  saveEnrollment(enrollment: OutreachEnrollment): Promise<void>
  /** Active enrollments of every workspace whose next step is due, oldest first. */
  dueEnrollments(now: string, limit: number): Promise<OutreachEnrollment[]>
  /** false when this step has already run for the enrollment (exactly-once sending). */
  recordRun(run: OutreachStepRun): Promise<boolean>
  finishRun(
    id: string,
    patch: Pick<OutreachStepRun, 'status' | 'mailMessageId' | 'taskId' | 'error'>,
  ): Promise<void>
  listRuns(workspaceId: string, sequenceId: string): Promise<OutreachStepRun[]>
  /** Emails a sender has sent from sequences since `since` (daily limit). */
  countSent(senderUserId: string, since: string): Promise<number>
}

const clone = <T>(value: T): T => structuredClone(value)

export class MemoryOutreachStore implements OutreachStore {
  private readonly sequences = new Map<string, OutreachSequence>()
  private readonly enrollments = new Map<string, OutreachEnrollment>()
  private readonly runs = new Map<string, OutreachStepRun>()

  async listSequences(workspaceId: string) {
    return [...this.sequences.values()]
      .filter((row) => row.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(clone)
  }
  async getSequence(workspaceId: string, id: string) {
    const row = this.sequences.get(id)
    return row && row.workspaceId === workspaceId ? clone(row) : null
  }
  async saveSequence(sequence: OutreachSequence) {
    this.sequences.set(sequence.id, clone(sequence))
  }
  async listEnrollments(workspaceId: string, query: EnrollmentQuery) {
    return [...this.enrollments.values()]
      .filter(
        (row) =>
          row.workspaceId === workspaceId &&
          (query.sequenceId === undefined || row.sequenceId === query.sequenceId) &&
          (query.contactId === undefined || row.contactId === query.contactId) &&
          (query.dealId === undefined || row.dealId === query.dealId),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, query.limit)
      .map(clone)
  }
  async getEnrollment(workspaceId: string, id: string) {
    const row = this.enrollments.get(id)
    return row && row.workspaceId === workspaceId ? clone(row) : null
  }
  async activeEnrollment(workspaceId: string, sequenceId: string, contactId: string) {
    const row = [...this.enrollments.values()].find(
      (item) =>
        item.workspaceId === workspaceId &&
        item.sequenceId === sequenceId &&
        item.contactId === contactId &&
        item.status === 'active',
    )
    return row ? clone(row) : null
  }
  async saveEnrollment(enrollment: OutreachEnrollment) {
    this.enrollments.set(enrollment.id, clone(enrollment))
  }
  async dueEnrollments(now: string, limit: number) {
    return [...this.enrollments.values()]
      .filter((row) => row.status === 'active' && row.nextAt !== null && row.nextAt <= now)
      .sort((a, b) => (a.nextAt ?? '').localeCompare(b.nextAt ?? ''))
      .slice(0, limit)
      .map(clone)
  }
  async recordRun(run: OutreachStepRun) {
    const done = [...this.runs.values()].some(
      (item) => item.enrollmentId === run.enrollmentId && item.stepId === run.stepId,
    )
    if (done) return false
    this.runs.set(run.id, clone(run))
    return true
  }
  async finishRun(
    id: string,
    patch: Pick<OutreachStepRun, 'status' | 'mailMessageId' | 'taskId' | 'error'>,
  ) {
    const row = this.runs.get(id)
    if (row) this.runs.set(id, { ...row, ...patch })
  }
  async listRuns(workspaceId: string, sequenceId: string) {
    return [...this.runs.values()]
      .filter((row) => row.workspaceId === workspaceId && row.sequenceId === sequenceId)
      .sort((a, b) => a.at.localeCompare(b.at))
      .map(clone)
  }
  async countSent(senderUserId: string, since: string) {
    return [...this.runs.values()].filter(
      (row) =>
        row.senderUserId === senderUserId &&
        row.kind === 'email' &&
        row.status === 'sent' &&
        row.at >= since,
    ).length
  }
}

const iso = (value: string) => new Date(value).toISOString()
const isoOrNull = (value: string | null) => (value ? iso(value) : null)

const sequenceRow = (row: typeof outreachSequences.$inferSelect): OutreachSequence => ({
  ...row,
  status: row.status as OutreachSequence['status'],
  steps: row.steps as OutreachStep[],
  sendWindow: row.sendWindow as SendWindow,
  createdAt: iso(row.createdAt),
  updatedAt: iso(row.updatedAt),
})

const enrollmentRow = (row: typeof outreachEnrollments.$inferSelect): OutreachEnrollment => ({
  ...row,
  status: row.status as OutreachEnrollmentStatus,
  nextAt: isoOrNull(row.nextAt),
  createdAt: iso(row.createdAt),
  updatedAt: iso(row.updatedAt),
})

const runRow = (row: typeof outreachStepRuns.$inferSelect): OutreachStepRun => ({
  ...row,
  kind: row.kind as OutreachStepKind,
  status: row.status as OutreachStepRun['status'],
  at: iso(row.at),
})

export class DrizzleOutreachStore implements OutreachStore {
  constructor(private readonly db: AeraDatabase) {}

  async listSequences(workspaceId: string) {
    const rows = await this.db
      .select()
      .from(outreachSequences)
      .where(eq(outreachSequences.workspaceId, workspaceId))
      .orderBy(desc(outreachSequences.updatedAt))
      .limit(500)
    return rows.map(sequenceRow)
  }

  async getSequence(workspaceId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(outreachSequences)
      .where(and(eq(outreachSequences.workspaceId, workspaceId), eq(outreachSequences.id, id)))
      .limit(1)
    return row ? sequenceRow(row) : null
  }

  async saveSequence(sequence: OutreachSequence) {
    const { id, workspaceId: _ws, createdAt: _created, createdBy: _by, ...rest } = sequence
    await this.db
      .insert(outreachSequences)
      .values(sequence)
      .onConflictDoUpdate({ target: outreachSequences.id, set: rest })
  }

  async listEnrollments(workspaceId: string, query: EnrollmentQuery) {
    const where: SQL[] = [eq(outreachEnrollments.workspaceId, workspaceId)]
    if (query.sequenceId !== undefined)
      where.push(eq(outreachEnrollments.sequenceId, query.sequenceId))
    if (query.contactId !== undefined)
      where.push(eq(outreachEnrollments.contactId, query.contactId))
    if (query.dealId !== undefined) where.push(eq(outreachEnrollments.dealId, query.dealId))
    const rows = await this.db
      .select()
      .from(outreachEnrollments)
      .where(and(...where))
      .orderBy(desc(outreachEnrollments.createdAt))
      .limit(query.limit)
    return rows.map(enrollmentRow)
  }

  async getEnrollment(workspaceId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(outreachEnrollments)
      .where(and(eq(outreachEnrollments.workspaceId, workspaceId), eq(outreachEnrollments.id, id)))
      .limit(1)
    return row ? enrollmentRow(row) : null
  }

  async activeEnrollment(workspaceId: string, sequenceId: string, contactId: string) {
    const [row] = await this.db
      .select()
      .from(outreachEnrollments)
      .where(
        and(
          eq(outreachEnrollments.workspaceId, workspaceId),
          eq(outreachEnrollments.sequenceId, sequenceId),
          eq(outreachEnrollments.contactId, contactId),
          eq(outreachEnrollments.status, 'active'),
        ),
      )
      .limit(1)
    return row ? enrollmentRow(row) : null
  }

  async saveEnrollment(enrollment: OutreachEnrollment) {
    const { id, workspaceId: _ws, createdAt: _created, ...rest } = enrollment
    await this.db
      .insert(outreachEnrollments)
      .values(enrollment)
      .onConflictDoUpdate({ target: outreachEnrollments.id, set: rest })
  }

  async dueEnrollments(now: string, limit: number) {
    const rows = await this.db
      .select()
      .from(outreachEnrollments)
      .where(and(eq(outreachEnrollments.status, 'active'), lte(outreachEnrollments.nextAt, now)))
      .orderBy(asc(outreachEnrollments.nextAt))
      .limit(limit)
    return rows.map(enrollmentRow)
  }

  async recordRun(run: OutreachStepRun) {
    const inserted = await this.db
      .insert(outreachStepRuns)
      .values(run)
      .onConflictDoNothing({ target: [outreachStepRuns.enrollmentId, outreachStepRuns.stepId] })
      .returning({ id: outreachStepRuns.id })
    return inserted.length > 0
  }

  async finishRun(
    id: string,
    patch: Pick<OutreachStepRun, 'status' | 'mailMessageId' | 'taskId' | 'error'>,
  ) {
    await this.db.update(outreachStepRuns).set(patch).where(eq(outreachStepRuns.id, id))
  }

  async listRuns(workspaceId: string, sequenceId: string) {
    const rows = await this.db
      .select()
      .from(outreachStepRuns)
      .where(
        and(
          eq(outreachStepRuns.workspaceId, workspaceId),
          eq(outreachStepRuns.sequenceId, sequenceId),
        ),
      )
      .orderBy(asc(outreachStepRuns.at))
      .limit(20_000)
    return rows.map(runRow)
  }

  async countSent(senderUserId: string, since: string) {
    const [row] = await this.db
      .select({ value: count() })
      .from(outreachStepRuns)
      .where(
        and(
          eq(outreachStepRuns.senderUserId, senderUserId),
          eq(outreachStepRuns.kind, 'email'),
          eq(outreachStepRuns.status, 'sent'),
          gte(outreachStepRuns.at, since),
        ),
      )
    return Number(row?.value ?? 0)
  }
}
