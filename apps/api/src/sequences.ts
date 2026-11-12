import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import {
  OUTREACH_STEP_KINDS,
  type CalendarStore,
  type MailMessage,
  type MailStore,
  type OutreachEnrollment,
  type OutreachSequence,
  type OutreachStep,
  type OutreachStepKind,
  type OutreachStore,
  type SendWindow,
} from '@aera/db'
import { crmDisplayName, workspaceRoleHasPermission, type CrmRecord } from '@aera/domain'
import type { Context, Hono } from 'hono'
import { zonedTime, zoneParts } from './calendar'
import type { CrmService } from './crm-service'
import { bearer, HttpError, jsonObject, type Env } from './http'
import type { ProfileDirectory, TeamTenantStore } from './team'

/**
 * «Цепочки» (HubSpot Sequences / amoCRM «Цепочки писем»): a manager enrolls contacts, AERA sends
 * the emails from the manager's own mailbox in one thread, creates the call and task steps and
 * stops by itself when the client replies or books a meeting.
 */

export type SendMail = (
  workspaceId: string,
  userId: string,
  body: Record<string, unknown>,
) => Promise<MailMessage>

export type SequenceDeps = {
  auth: AuthService
  store: TeamTenantStore
  outreach: OutreachStore
  mail: MailStore
  calendar: CalendarStore
  profiles: ProfileDirectory
  crm?: CrmService
  /** Sends from the manager's mailbox (mail module). Absent: email steps fail with «mailbox». */
  send?: SendMail
  now?: () => Date
  log?: (message: string, fields: Record<string, unknown>) => void
}

export const SEQUENCE_LIMITS = {
  steps: 10,
  delayDays: 60,
  enrollBatch: 100,
  /** Emails per sender per rolling 24 hours, so a manager's mailbox is never flagged as spam. */
  dailyEmails: 200,
  tickBatch: 100,
} as const

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/
const STEP_ID = /^st_[a-z0-9]{6,40}$/
const ENROLLMENT_SCAN = 5000
const HOUR = 3_600_000
const DAY = 86_400_000

const invalid = (fields: Record<string, string>) =>
  new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', fields)
const notFound = () => new HttpError(404, 'NOT_FOUND', 'errors.notFound')

const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null

const minutesOf = (value: string) => {
  const match = TIME.exec(value)
  return match ? Number(match[1]) * 60 + Number(match[2]) : -1
}

const safeZone = (zone: string | null | undefined) => {
  try {
    if (zone) {
      new Intl.DateTimeFormat('en', { timeZone: zone })
      return zone
    }
  } catch {
    // fall through
  }
  return 'Europe/Moscow'
}

export const DEFAULT_WINDOW: SendWindow = { days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' }

/** First moment at or after `from` inside the sending window, in the workspace time zone. */
export function nextSendTime(from: number, window: SendWindow, timeZone: string): number {
  const start = minutesOf(window.from)
  const end = minutesOf(window.to)
  const today = zoneParts(from, timeZone).date
  for (let offset = 0; offset < 15; offset += 1) {
    const [y, m, d] = today.split('-').map(Number) as [number, number, number]
    const date = new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10)
    const weekday = zoneParts(zonedTime(date, 12 * 60, timeZone), timeZone).weekday
    if (!window.days.includes(weekday)) continue
    const open = zonedTime(date, start, timeZone)
    const close = zonedTime(date, end, timeZone)
    if (from < close) return Math.max(from, open)
  }
  return from
}

/** `{{first_name | коллега}}` style merge fields; unknown fields render as their fallback. */
export function renderMergeFields(template: string, values: Record<string, string | null>) {
  return template.replace(
    /\{\{\s*([a-z_]{2,20})\s*(?:\|\s*([^}]{0,60}?)\s*)?\}\}/g,
    (_all, key: string, fallback?: string) => values[key]?.trim() || fallback || '',
  )
}

// --- Validation ---------------------------------------------------------------------------------

function parseSteps(value: unknown): OutreachStep[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > SEQUENCE_LIMITS.steps)
    throw invalid({ steps: 'INVALID' })
  const seen = new Set<string>()
  return value.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw invalid({ [`steps.${index}`]: 'INVALID' })
    const item = raw as Record<string, unknown>
    const kind = item['kind'] as OutreachStepKind
    if (!OUTREACH_STEP_KINDS.includes(kind)) throw invalid({ [`steps.${index}.kind`]: 'INVALID' })
    const delayDays = item['delayDays']
    if (
      typeof delayDays !== 'number' ||
      !Number.isInteger(delayDays) ||
      delayDays < 0 ||
      delayDays > SEQUENCE_LIMITS.delayDays
    )
      throw invalid({ [`steps.${index}.delayDays`]: 'INVALID' })
    const body = text(item['body'], kind === 'email' ? 10_000 : 2000)
    if (!body) throw invalid({ [`steps.${index}.body`]: 'REQUIRED' })
    const subject = kind === 'email' ? text(item['subject'], 200) : null
    if (subject && /[\r\n]/.test(subject)) throw invalid({ [`steps.${index}.subject`]: 'INVALID' })
    const requested = typeof item['id'] === 'string' ? item['id'] : ''
    const id =
      STEP_ID.test(requested) && !seen.has(requested)
        ? requested
        : `st_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    seen.add(id)
    return { id, kind, delayDays, subject, body }
  })
}

function parseWindow(value: unknown): SendWindow {
  if (value === undefined) return DEFAULT_WINDOW
  if (!value || typeof value !== 'object') throw invalid({ sendWindow: 'INVALID' })
  const item = value as Record<string, unknown>
  const days = Array.isArray(item['days'])
    ? [...new Set(item['days'])].filter(
        (day): day is number =>
          typeof day === 'number' && Number.isInteger(day) && day >= 1 && day <= 7,
      )
    : []
  const from = typeof item['from'] === 'string' ? item['from'] : ''
  const to = typeof item['to'] === 'string' ? item['to'] : ''
  if (!days.length || minutesOf(from) < 0 || minutesOf(to) <= minutesOf(from))
    throw invalid({ sendWindow: 'INVALID' })
  return { days: days.sort(), from, to }
}

function firstEmailNeedsSubject(steps: OutreachStep[]) {
  const first = steps.find((step) => step.kind === 'email')
  if (first && !first.subject)
    throw invalid({ [`steps.${steps.indexOf(first)}.subject`]: 'REQUIRED' })
}

// --- DTOs ---------------------------------------------------------------------------------------

type SequenceStats = {
  enrolled: number
  active: number
  completed: number
  replied: number
  meetings: number
  stopped: number
  failed: number
  emailsSent: number
  /** Share of enrolled contacts who replied; null until someone got an email. */
  replyRate: number | null
}

function statsOf(enrollments: OutreachEnrollment[], emailsSent: number): SequenceStats {
  const count = (test: (row: OutreachEnrollment) => boolean) => enrollments.filter(test).length
  const reached = count((row) => row.threadMessageId !== null)
  const replied = count((row) => row.stopReason === 'replied')
  return {
    enrolled: enrollments.length,
    active: count((row) => row.status === 'active'),
    completed: count((row) => row.status === 'completed'),
    replied,
    meetings: count((row) => row.stopReason === 'meeting'),
    stopped: count((row) => row.status === 'stopped'),
    failed: count((row) => row.status === 'failed'),
    emailsSent,
    replyRate: reached ? replied / reached : null,
  }
}

const sequenceDto = (sequence: OutreachSequence) => ({
  id: sequence.id,
  name: sequence.name,
  status: sequence.status,
  steps: sequence.steps,
  stopOnReply: sequence.stopOnReply,
  stopOnMeeting: sequence.stopOnMeeting,
  sendWindow: sequence.sendWindow,
  createdBy: sequence.createdBy,
  createdAt: sequence.createdAt,
  updatedAt: sequence.updatedAt,
})

const enrollmentDto = (row: OutreachEnrollment, contactName: string | null) => ({
  id: row.id,
  sequenceId: row.sequenceId,
  contactId: row.contactId,
  contactName,
  dealId: row.dealId,
  email: row.email,
  senderUserId: row.senderUserId,
  status: row.status,
  stopReason: row.stopReason,
  nextStep: row.nextStep,
  nextAt: row.nextAt,
  lastError: row.lastError,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

// --- Routes and runner --------------------------------------------------------------------------

export function registerSequenceRoutes(app: Hono<Env>, deps: SequenceDeps) {
  const now = deps.now ?? (() => new Date())
  const log = deps.log ?? ((message, fields) => console.warn(message, fields))

  const access = async (c: Context<Env>, write = false) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const permission = write ? 'sales.write' : 'sales.read'
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: permission })
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return {
      workspaceId,
      userId,
      workspace,
      manager: workspaceRoleHasPermission(membership.role, 'sales.manage'),
    }
  }

  const contactNames = async (workspaceId: string, ids: string[]) => {
    const names = new Map<string, string | null>()
    for (const id of new Set(ids)) {
      const record = deps.crm ? await deps.crm.store.getRecord(workspaceId, 'contact', id) : null
      names.set(id, record && !record.deletedAt ? crmDisplayName(record) : null)
    }
    return names
  }

  const loadSequence = async (workspaceId: string, id: string) => {
    const sequence = await deps.outreach.getSequence(workspaceId, id)
    if (!sequence) throw notFound()
    return sequence
  }

  const statsFor = async (workspaceId: string, sequenceId: string) => {
    const enrollments = await deps.outreach.listEnrollments(workspaceId, {
      sequenceId,
      limit: ENROLLMENT_SCAN,
    })
    const runs = await deps.outreach.listRuns(workspaceId, sequenceId)
    const sent = runs.filter((run) => run.kind === 'email' && run.status === 'sent').length
    return { enrollments, runs, stats: statsOf(enrollments, sent) }
  }

  const mailbox = async (workspaceId: string, userId: string) => {
    const account = (await deps.mail.listAccounts(workspaceId)).find(
      (item) => item.userId === userId,
    )
    return account ? { address: account.address, status: account.status } : null
  }

  const base = '/workspaces/:workspaceId/sequences'

  app.get(base, async (c) => {
    const { workspaceId, userId } = await access(c)
    const sequences = (await deps.outreach.listSequences(workspaceId)).filter(
      (item) => item.status !== 'archived' || c.req.query('archived') === '1',
    )
    const items = []
    for (const sequence of sequences)
      items.push({
        ...sequenceDto(sequence),
        stats: (await statsFor(workspaceId, sequence.id)).stats,
      })
    return c.json({
      sequences: items,
      mailbox: await mailbox(workspaceId, userId),
      limits: { dailyEmails: SEQUENCE_LIMITS.dailyEmails, steps: SEQUENCE_LIMITS.steps },
    })
  })

  const parseSequenceBody = (body: Record<string, unknown>, previous?: OutreachSequence) => {
    const name = text(body['name'], 120) ?? previous?.name ?? null
    if (!name) throw invalid({ name: 'REQUIRED' })
    const steps =
      body['steps'] === undefined && previous ? previous.steps : parseSteps(body['steps'])
    firstEmailNeedsSubject(steps)
    const flag = (key: 'stopOnReply' | 'stopOnMeeting') =>
      typeof body[key] === 'boolean' ? (body[key] as boolean) : (previous?.[key] ?? true)
    const sendWindow =
      body['sendWindow'] === undefined && previous
        ? previous.sendWindow
        : parseWindow(body['sendWindow'])
    const status = body['status']
    if (status !== undefined && !['active', 'paused', 'archived'].includes(String(status)))
      throw invalid({ status: 'INVALID' })
    return {
      name,
      steps,
      stopOnReply: flag('stopOnReply'),
      stopOnMeeting: flag('stopOnMeeting'),
      sendWindow,
      status: (status as OutreachSequence['status'] | undefined) ?? previous?.status ?? 'active',
    }
  }

  app.post(base, async (c) => {
    const { workspaceId, userId } = await access(c, true)
    const fields = parseSequenceBody(await jsonObject(c))
    const at = now().toISOString()
    const sequence: OutreachSequence = {
      id: `seq_${randomUUID()}`,
      workspaceId,
      ...fields,
      createdBy: userId,
      createdAt: at,
      updatedAt: at,
    }
    await deps.outreach.saveSequence(sequence)
    return c.json({ sequence: sequenceDto(sequence) }, 201)
  })

  app.get(`${base}/:sequenceId`, async (c) => {
    const { workspaceId, userId, manager } = await access(c)
    const sequence = await loadSequence(workspaceId, c.req.param('sequenceId'))
    const { enrollments, runs, stats } = await statsFor(workspaceId, sequence.id)
    const visible = enrollments
      .filter((row) => manager || row.senderUserId === userId)
      .slice(0, 500)
    const names = await contactNames(
      workspaceId,
      visible.map((row) => row.contactId),
    )
    const steps = sequence.steps.map((step) => {
      const mine = runs.filter((run) => run.stepId === step.id)
      return {
        stepId: step.id,
        sent: mine.filter((run) => run.status === 'sent').length,
        done: mine.filter((run) => run.status === 'done').length,
        failed: mine.filter((run) => run.status === 'failed').length,
        waiting: enrollments.filter(
          (row) => row.status === 'active' && sequence.steps[row.nextStep]?.id === step.id,
        ).length,
      }
    })
    return c.json({
      sequence: sequenceDto(sequence),
      stats,
      steps,
      enrollments: visible.map((row) => enrollmentDto(row, names.get(row.contactId) ?? null)),
      mailbox: await mailbox(workspaceId, userId),
    })
  })

  app.put(`${base}/:sequenceId`, async (c) => {
    const { workspaceId, userId, manager } = await access(c, true)
    const previous = await loadSequence(workspaceId, c.req.param('sequenceId'))
    if (!manager && previous.createdBy !== userId)
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        required: 'sales.manage',
      })
    const fields = parseSequenceBody(await jsonObject(c), previous)
    const at = now().toISOString()
    const sequence: OutreachSequence = { ...previous, ...fields, updatedAt: at }
    await deps.outreach.saveSequence(sequence)
    if (sequence.status === 'archived' && previous.status !== 'archived') {
      for (const row of await deps.outreach.listEnrollments(workspaceId, {
        sequenceId: sequence.id,
        limit: ENROLLMENT_SCAN,
      }))
        if (row.status === 'active')
          await deps.outreach.saveEnrollment({
            ...row,
            status: 'stopped',
            stopReason: 'sequence_archived',
            nextAt: null,
            updatedAt: at,
          })
    }
    return c.json({ sequence: sequenceDto(sequence) })
  })

  app.post(`${base}/:sequenceId/enroll`, async (c) => {
    const { workspaceId, userId, workspace } = await access(c, true)
    const sequence = await loadSequence(workspaceId, c.req.param('sequenceId'))
    if (sequence.status !== 'active')
      throw new HttpError(409, 'SEQUENCE_NOT_ACTIVE', 'errors.conflict')
    const body = await jsonObject(c)
    const ids = Array.isArray(body['contactIds'])
      ? [...new Set(body['contactIds'].filter((id): id is string => typeof id === 'string'))]
      : []
    if (!ids.length || ids.length > SEQUENCE_LIMITS.enrollBatch)
      throw invalid({ contactIds: 'INVALID' })
    const dealId = text(body['dealId'], 120)
    if (dealId && deps.crm) {
      const deal = await deps.crm.store.getRecord(workspaceId, 'deal', dealId)
      if (!deal || deal.deletedAt) throw invalid({ dealId: 'NOT_FOUND' })
    }
    if (
      sequence.steps.some((step) => step.kind === 'email') &&
      !(await mailbox(workspaceId, userId))
    )
      throw new HttpError(409, 'MAIL_ACCOUNT_REQUIRED', 'errors.conflict')
    const zone = safeZone(workspace.timezone)
    const at = now()
    const first = sequence.steps[0]!
    const nextAt = new Date(
      nextSendTime(at.getTime() + first.delayDays * DAY, sequence.sendWindow, zone),
    ).toISOString()
    const enrolled: string[] = []
    const skipped: Array<{ contactId: string; reason: string }> = []
    for (const contactId of ids) {
      const record = deps.crm
        ? await deps.crm.store.getRecord(workspaceId, 'contact', contactId)
        : null
      if (!record || record.deletedAt || record.objectType !== 'contact') {
        skipped.push({ contactId, reason: 'not_found' })
        continue
      }
      if (!record.email) {
        skipped.push({ contactId, reason: 'no_email' })
        continue
      }
      if (await deps.outreach.activeEnrollment(workspaceId, sequence.id, contactId)) {
        skipped.push({ contactId, reason: 'already' })
        continue
      }
      const id = `enr_${randomUUID()}`
      await deps.outreach.saveEnrollment({
        id,
        workspaceId,
        sequenceId: sequence.id,
        contactId,
        dealId: ids.length === 1 ? dealId : null,
        email: record.email.toLowerCase(),
        senderUserId: userId,
        status: 'active',
        stopReason: null,
        nextStep: 0,
        nextAt,
        threadMessageId: null,
        threadSubject: null,
        lastError: null,
        createdAt: at.toISOString(),
        updatedAt: at.toISOString(),
      })
      enrolled.push(id)
    }
    return c.json({ enrolled: enrolled.length, skipped, nextAt }, 201)
  })

  app.post(`${base}/:sequenceId/enrollments/:enrollmentId/stop`, async (c) => {
    const { workspaceId, userId, manager } = await access(c, true)
    const row = await deps.outreach.getEnrollment(workspaceId, c.req.param('enrollmentId'))
    if (!row || row.sequenceId !== c.req.param('sequenceId')) throw notFound()
    if (!manager && row.senderUserId !== userId)
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        required: 'sales.manage',
      })
    if (row.status !== 'active') return c.json({ enrollment: enrollmentDto(row, null) })
    const stopped: OutreachEnrollment = {
      ...row,
      status: 'stopped',
      stopReason: 'manual',
      nextAt: null,
      updatedAt: now().toISOString(),
    }
    await deps.outreach.saveEnrollment(stopped)
    return c.json({ enrollment: enrollmentDto(stopped, null) })
  })

  /** Sequences a contact or a deal is in, for the record card. */
  app.get('/workspaces/:workspaceId/sequence-enrollments', async (c) => {
    const { workspaceId } = await access(c)
    const contactId = c.req.query('contactId')?.trim() || undefined
    const dealId = c.req.query('dealId')?.trim() || undefined
    if (!contactId && !dealId) throw invalid({ contactId: 'REQUIRED' })
    const rows = await deps.outreach.listEnrollments(workspaceId, {
      ...(contactId ? { contactId } : dealId ? { dealId } : {}),
      limit: 50,
    })
    const sequences = new Map<string, OutreachSequence | null>()
    for (const row of rows)
      if (!sequences.has(row.sequenceId))
        sequences.set(row.sequenceId, await deps.outreach.getSequence(workspaceId, row.sequenceId))
    return c.json({
      enrollments: rows.map((row) => {
        const sequence = sequences.get(row.sequenceId)
        return {
          ...enrollmentDto(row, null),
          sequenceName: sequence?.name ?? null,
          totalSteps: sequence?.steps.length ?? null,
          nextKind: sequence?.steps[row.nextStep]?.kind ?? null,
        }
      }),
    })
  })

  // --- Runner -----------------------------------------------------------------------------------

  const save = (row: OutreachEnrollment, patch: Partial<OutreachEnrollment>) =>
    deps.outreach.saveEnrollment({ ...row, ...patch, updatedAt: now().toISOString() })

  const stop = (
    row: OutreachEnrollment,
    status: 'stopped' | 'failed',
    reason: string,
    error?: string,
  ) =>
    save(row, { status, stopReason: reason, nextAt: null, ...(error ? { lastError: error } : {}) })

  const replied = async (row: OutreachEnrollment) =>
    (await deps.mail.listMessages(row.workspaceId, { contactId: row.contactId, limit: 50 })).some(
      (message) => message.direction === 'in' && message.sentAt > row.createdAt,
    )

  const bookedMeeting = async (row: OutreachEnrollment, at: Date) =>
    (
      await deps.calendar.listEvents(row.workspaceId, {
        from: row.createdAt,
        to: new Date(at.getTime() + 120 * DAY).toISOString(),
      })
    ).some(
      (event) =>
        event.contactId === row.contactId &&
        event.status === 'scheduled' &&
        event.createdAt > row.createdAt,
    )

  const mergeValues = async (row: OutreachEnrollment, contact: CrmRecord | null) => {
    const sender = await deps.profiles.getUser(row.senderUserId)
    let company: string | null = null
    if (contact?.objectType === 'contact' && contact.primaryCompanyId && deps.crm) {
      const record = await deps.crm.store.getRecord(
        row.workspaceId,
        'company',
        contact.primaryCompanyId,
      )
      company = record?.objectType === 'company' && !record.deletedAt ? record.name : null
    }
    let deal: string | null = null
    if (row.dealId && deps.crm) {
      const record = await deps.crm.store.getRecord(row.workspaceId, 'deal', row.dealId)
      deal = record?.objectType === 'deal' && !record.deletedAt ? record.name : null
    }
    const person = contact?.objectType === 'contact' ? contact : null
    return {
      first_name: person?.firstName ?? null,
      last_name: person?.lastName ?? null,
      name: person ? [person.firstName, person.lastName].filter(Boolean).join(' ') : null,
      company,
      deal,
      manager: sender?.displayName ?? null,
    }
  }

  const advance = async (
    row: OutreachEnrollment,
    sequence: OutreachSequence,
    zone: string,
    patch: Partial<OutreachEnrollment>,
  ) => {
    const index = row.nextStep + 1
    const next = sequence.steps[index]
    if (!next) return save(row, { ...patch, status: 'completed', nextStep: index, nextAt: null })
    const at = nextSendTime(now().getTime() + next.delayDays * DAY, sequence.sendWindow, zone)
    return save(row, { ...patch, nextStep: index, nextAt: new Date(at).toISOString() })
  }

  const runOne = async (row: OutreachEnrollment) => {
    const at = now()
    const later = (ms: number) => save(row, { nextAt: new Date(at.getTime() + ms).toISOString() })
    const sequence = await deps.outreach.getSequence(row.workspaceId, row.sequenceId)
    if (!sequence || sequence.status === 'archived')
      return stop(row, 'stopped', 'sequence_archived')
    if (sequence.status === 'paused') return later(HOUR)
    const repo = await deps.store.forWorkspace(row.workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active') return later(6 * HOUR)
    const member = (await deps.store.listMemberships(row.senderUserId)).find(
      (item) => item.workspaceId === row.workspaceId && item.status === 'active',
    )
    if (!member) return stop(row, 'stopped', 'sender_left')
    if (sequence.stopOnReply && (await replied(row))) return stop(row, 'stopped', 'replied')
    if (sequence.stopOnMeeting && (await bookedMeeting(row, at)))
      return stop(row, 'stopped', 'meeting')
    const step = sequence.steps[row.nextStep]
    if (!step) return save(row, { status: 'completed', nextAt: null })
    const zone = safeZone(workspace.timezone)
    const windowAt = nextSendTime(at.getTime(), sequence.sendWindow, zone)
    if (windowAt > at.getTime()) return save(row, { nextAt: new Date(windowAt).toISOString() })

    const contact = deps.crm
      ? await deps.crm.store.getRecord(row.workspaceId, 'contact', row.contactId)
      : null
    if (!contact || contact.deletedAt) return stop(row, 'stopped', 'contact_deleted')
    const values = await mergeValues(row, contact)

    if (step.kind === 'email') {
      if (
        (await deps.outreach.countSent(
          row.senderUserId,
          new Date(at.getTime() - DAY).toISOString(),
        )) >= SEQUENCE_LIMITS.dailyEmails
      )
        return later(HOUR)
    }
    const runId = `srun_${randomUUID()}`
    const claimed = await deps.outreach.recordRun({
      id: runId,
      workspaceId: row.workspaceId,
      sequenceId: sequence.id,
      enrollmentId: row.id,
      stepId: step.id,
      kind: step.kind,
      status: 'pending',
      senderUserId: row.senderUserId,
      mailMessageId: null,
      taskId: null,
      error: null,
      at: at.toISOString(),
    })
    // Another runner already took this step: never send twice, just move on.
    if (!claimed) return advance(row, sequence, zone, {})

    if (step.kind === 'email') {
      if (!deps.send) {
        await deps.outreach.finishRun(runId, {
          status: 'failed',
          mailMessageId: null,
          taskId: null,
          error: 'MAIL_ACCOUNT_REQUIRED',
        })
        return stop(row, 'failed', 'mailbox', 'MAIL_ACCOUNT_REQUIRED')
      }
      const subject = step.subject
        ? renderMergeFields(step.subject, values)
        : row.threadSubject
          ? `Re: ${row.threadSubject.replace(/^(re:\s*)+/i, '')}`
          : sequence.name
      try {
        const message = await deps.send(row.workspaceId, row.senderUserId, {
          to: row.email,
          subject: subject.replace(/[\r\n]+/g, ' ').slice(0, 300),
          text: renderMergeFields(step.body, values),
          contactId: row.contactId,
          ...(row.dealId ? { dealId: row.dealId } : {}),
          ...(row.threadMessageId ? { inReplyTo: row.threadMessageId } : {}),
        })
        if (message.status !== 'sent') {
          await deps.outreach.finishRun(runId, {
            status: 'failed',
            mailMessageId: message.id,
            taskId: null,
            error: message.error,
          })
          return stop(row, 'failed', 'send_failed', message.error ?? 'SEND_FAILED')
        }
        await deps.outreach.finishRun(runId, {
          status: 'sent',
          mailMessageId: message.id,
          taskId: null,
          error: null,
        })
        return advance(row, sequence, zone, {
          threadMessageId: message.messageId,
          threadSubject: row.threadSubject ?? subject,
          lastError: null,
        })
      } catch (error) {
        const code = error instanceof HttpError ? error.code : 'SEND_FAILED'
        await deps.outreach.finishRun(runId, {
          status: 'failed',
          mailMessageId: null,
          taskId: null,
          error: code,
        })
        return stop(
          row,
          'failed',
          code === 'MAIL_ACCOUNT_REQUIRED' ? 'mailbox' : 'send_failed',
          code,
        )
      }
    }

    // Call and task steps land in «Задачи» of the sender, linked to the contact and the deal.
    const ru = (workspace.locale ?? 'ru').startsWith('ru')
    const name = crmDisplayName(contact)
    const body = renderMergeFields(step.body, values)
    const title =
      step.kind === 'call'
        ? ru
          ? `Позвонить: ${name}`
          : `Call ${name}`
        : (body.split('\n')[0] ?? '').slice(0, 200) ||
          (ru ? `Цепочка «${sequence.name}»` : sequence.name)
    const key = `sequence:${row.id}:${step.id}`
    const result = await repo.work().commit({ key, hash: key }, (engine) => ({
      status: 201,
      body: engine.createTask(
        {
          title,
          body: `${body}\n\n${ru ? 'Цепочка' : 'Sequence'}: ${sequence.name}`.slice(0, 4000),
          type: step.kind === 'call' ? 'call' : 'todo',
          ownerId: row.senderUserId,
          origin: 'user',
          dueAt: new Date(at.getTime() + 2 * HOUR).toISOString(),
          associations: [
            { entityType: 'contact', entityId: row.contactId },
            ...(row.dealId ? [{ entityType: 'deal', entityId: row.dealId }] : []),
          ],
        },
        row.senderUserId,
      ),
    }))
    const taskId = (result.body as { task?: { id?: string } }).task?.id ?? null
    await deps.outreach.finishRun(runId, {
      status: 'done',
      mailMessageId: null,
      taskId,
      error: null,
    })
    return advance(row, sequence, zone, {})
  }

  let running = false
  /** One pass over due enrollments; safe to call from a timer, never overlaps itself. */
  const runDue = async (): Promise<number> => {
    if (running) return 0
    running = true
    let handled = 0
    try {
      for (const row of await deps.outreach.dueEnrollments(
        now().toISOString(),
        SEQUENCE_LIMITS.tickBatch,
      )) {
        try {
          await runOne(row)
          handled += 1
        } catch (error) {
          log('sequences.step_failed', { enrollmentId: row.id, error: String(error).slice(0, 200) })
          await save(row, { nextAt: new Date(now().getTime() + HOUR).toISOString() }).catch(
            () => undefined,
          )
        }
      }
    } finally {
      running = false
    }
    return handled
  }

  return { runDue }
}

/** Runs due sequence steps every minute. */
export function startSequenceScheduler(runDue: () => Promise<number>, everyMs = 60_000) {
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  const tick = async () => {
    try {
      await runDue()
    } catch {
      // Per-enrollment failures are recorded on the enrollment; keep the loop alive.
    }
    if (!stopped) timer = setTimeout(() => void tick(), everyMs)
  }
  timer = setTimeout(() => void tick(), 45_000)
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}
