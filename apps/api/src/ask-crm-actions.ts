import {
  NativeRecordFailure,
  type NativeCommand,
  type NativeCommandContext,
  type NativeOrigin,
} from '@aera/domain'
import type { NativeRecordsStore } from '@aera/db'
import type { WorkspaceRepository } from '@aera/ingestion'

/**
 * Ask AERA → own CRM: what a person may ask Ask to change, as a proposal they confirm.
 * Text is parsed into one of a few exact actions; the server then resolves the deal and stage
 * and keeps the proposal. Nothing is written until the same person confirms it.
 */

export const ASK_CRM_ACTIONS = [
  'move_deal',
  'close_deal',
  'set_deal_amount',
  'create_deal',
] as const
export type AskCrmActionType = (typeof ASK_CRM_ACTIONS)[number]

export type AskCrmIntent =
  | { type: 'move_deal'; deal: string; stage: string }
  | { type: 'close_deal'; deal: string; outcome: 'won' | 'lost' }
  | { type: 'set_deal_amount'; deal: string; amountMinor: number }
  | { type: 'create_deal'; name: string; amountMinor: number | null }

/** Minutes a proposal waits for the person's answer. */
export const ASK_CRM_PROPOSAL_TTL_MS = 30 * 60_000

const clean = (value: string) =>
  value
    .trim()
    .replace(/^[«"“'„]+|[»"”'.!?]+$/g, '')
    .trim()

/** «150 000», «150000,50», «1 250 000 ₽» → kopecks; null when not a positive amount. */
export function parseRubles(text: string): number | null {
  const digits = text.replace(/[\s ]/g, '').replace(',', '.')
  if (!/^\d+(\.\d{1,2})?$/.test(digits)) return null
  const minor = Math.round(Number(digits) * 100)
  return Number.isSafeInteger(minor) && minor > 0 ? minor : null
}

const MONEY = String.raw`(\d[\d\s ]*(?:[.,]\d{1,2})?)\s*(?:₽|руб(?:\.|лей|ля|ль)?|р\.?)?`

/** One CRM action in a person's words, or null when the message asks for none. */
export function parseAskCrmIntent(message: string): AskCrmIntent | null {
  const text = message.trim().replace(/\s+/g, ' ')
  if (text.length > 300) return null
  let match = text.match(
    /^(?:пожалуйста,?\s+)?(?:закрой|отметь|пометь)\s+сделку\s+(.+?)\s+как\s+(успешн\S*|выигран\S*|проигран\S*|неуспешн\S*|отказ\S*|потерян\S*)$/i,
  )
  if (match)
    return {
      type: 'close_deal',
      deal: clean(match[1]!),
      outcome: /^(успешн|выигран)/i.test(match[2]!) ? 'won' : 'lost',
    }
  match = text.match(
    /^(?:пожалуйста,?\s+)?(?:перенеси|перемести|переведи|передвинь|сдвинь)\s+сделку\s+(.+?)\s+(?:на|в)\s+(?:этап\s+)?(.+)$/i,
  )
  if (match) return { type: 'move_deal', deal: clean(match[1]!), stage: clean(match[2]!) }
  match = text.match(
    new RegExp(
      String.raw`^(?:пожалуйста,?\s+)?(?:поставь|измени|установи|обнови|поменяй)\s+сумму\s+(?:сделки\s+|в\s+сделке\s+)?(.+?)\s+(?:на\s+)?${MONEY}$`,
      'i',
    ),
  )
  if (match) {
    const amountMinor = parseRubles(match[2]!)
    return amountMinor ? { type: 'set_deal_amount', deal: clean(match[1]!), amountMinor } : null
  }
  match = text.match(
    new RegExp(
      String.raw`^(?:пожалуйста,?\s+)?(?:создай|заведи|добавь)\s+(?:новую\s+)?сделку\s+(.+?)(?:\s+на\s+${MONEY})?$`,
      'i',
    ),
  )
  if (match) {
    const amountMinor = match[2] ? parseRubles(match[2]) : null
    if (match[2] && !amountMinor) return null
    const name = clean(match[1]!)
    return name ? { type: 'create_deal', name: name.slice(0, 200), amountMinor } : null
  }
  return null
}

export type AskCrmProposalStatus = 'proposed' | 'confirmed' | 'rejected' | 'failed' | 'expired'

/** What the person sees before saying yes: names only, never an internal code. */
export type AskCrmProposalSummary = {
  dealName: string
  dealId: string | null
  fromStage: string | null
  toStage: string | null
  fromAmountMinor: number | null
  toAmountMinor: number | null
  currency: string | null
}

export type AskCrmProposal = {
  id: string
  type: AskCrmActionType
  status: AskCrmProposalStatus
  actorId: string
  summary: AskCrmProposalSummary
  /** The exact command the confirmation runs; built by the server, never by the model. */
  command: NativeCommand
  /** The deal version the proposal was made against: a change in between makes it stale. */
  dealVersion: number | null
  createdAt: string
  expiresAt: string
  decidedAt: string | null
  failure: string | null
}

const COLLECTION = 'ask_crm_action'

type Deal = {
  id: string
  name: string
  version: number
  pipelineId: string
  stageId: string
  amountMinor: number | null
  currency: string | null
}
type Stage = { id: string; name: string; kind?: string; position?: number }
type Pipeline = { id: string; name: string; stages?: Stage[] }

export type AskCrmContext = (options: {
  origin: NativeOrigin
  confirmed: boolean
  correlationId: string | null
  idempotencyKey: string | null
  route: string
}) => NativeCommandContext

export class AskCrmActionError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
  ) {
    super(code)
  }
}

const norm = (value: string) => value.trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ')

/**
 * Proposals live with the workspace (documents), are made and decided by one person, expire after
 * 30 minutes and run once. A refusal or an expiry changes nothing in the CRM.
 */
export function createAskCrmActions(deps: {
  records: NativeRecordsStore
  documents: (
    workspaceId: string,
  ) => Promise<Pick<WorkspaceRepository, 'getWorkspaceDocument' | 'putWorkspaceDocument'>>
  now: () => Date
  newId: () => string
}) {
  const read = async (workspaceId: string, command: NativeCommand, ctx: NativeCommandContext) =>
    (await deps.records.run(workspaceId, command, ctx)).body as Record<string, unknown>

  async function findDeal(workspaceId: string, name: string, ctx: NativeCommandContext) {
    const listed = await read(
      workspaceId,
      {
        type: 'list',
        object: 'deal',
        query: {
          limit: 20,
          cursor: null,
          sort: null,
          q: name.slice(0, 200),
          ownerId: null,
          pipelineId: null,
          stageId: null,
          companyId: null,
          contactId: null,
          tag: null,
          source: null,
          archived: false,
          deleted: false,
          viewId: null,
        },
      },
      ctx,
    )
    const items = (Array.isArray(listed.items) ? listed.items : []) as Deal[]
    const exact = items.filter((deal) => norm(deal.name) === norm(name))
    const pool = exact.length ? exact : items.filter((deal) => norm(deal.name).includes(norm(name)))
    if (pool.length === 0) throw new AskCrmActionError(404, 'DEAL_NOT_FOUND')
    if (pool.length > 1) throw new AskCrmActionError(409, 'DEAL_AMBIGUOUS')
    return (await read(workspaceId, { type: 'get', object: 'deal', id: pool[0]!.id }, ctx)) as Deal
  }

  async function pipelines(workspaceId: string, ctx: NativeCommandContext) {
    const listed = await read(
      workspaceId,
      {
        type: 'list',
        object: 'pipeline',
        query: {
          limit: 100,
          cursor: null,
          sort: null,
          q: '',
          ownerId: null,
          pipelineId: null,
          stageId: null,
          companyId: null,
          contactId: null,
          tag: null,
          source: null,
          archived: false,
          deleted: false,
          viewId: null,
        },
      },
      ctx,
    )
    return (Array.isArray(listed.items) ? listed.items : []) as Pipeline[]
  }

  const stageName = (all: Pipeline[], stageId: string) =>
    all.flatMap((pipeline) => pipeline.stages ?? []).find((stage) => stage.id === stageId)?.name ??
    null

  async function save(workspaceId: string, proposal: AskCrmProposal) {
    const repo = await deps.documents(workspaceId)
    await repo.putWorkspaceDocument({
      workspaceId,
      collection: COLLECTION,
      id: proposal.id,
      doc: proposal as unknown as Record<string, unknown>,
      createdAt: proposal.createdAt,
      updatedAt: deps.now().toISOString(),
    })
  }

  async function load(workspaceId: string, id: string, actorId: string) {
    const repo = await deps.documents(workspaceId)
    const stored = await repo.getWorkspaceDocument(COLLECTION, id)
    const proposal = stored?.doc as AskCrmProposal | undefined
    // Somebody else's proposal is not theirs to decide: it does not exist for them.
    if (!proposal || proposal.actorId !== actorId)
      throw new AskCrmActionError(404, 'PROPOSAL_NOT_FOUND')
    return proposal
  }

  return {
    /** Builds the exact change and keeps it as a proposal. Nothing in the CRM changes. */
    async propose(
      workspaceId: string,
      actorId: string,
      intent: AskCrmIntent,
      context: AskCrmContext,
    ): Promise<AskCrmProposal> {
      const ctx = context({
        origin: 'AI',
        confirmed: false,
        correlationId: null,
        idempotencyKey: null,
        route: 'ask crm propose',
      })
      const at = deps.now()
      const base = {
        id: deps.newId(),
        type: intent.type,
        status: 'proposed' as const,
        actorId,
        createdAt: at.toISOString(),
        expiresAt: new Date(at.getTime() + ASK_CRM_PROPOSAL_TTL_MS).toISOString(),
        decidedAt: null,
        failure: null,
      }
      let proposal: AskCrmProposal
      if (intent.type === 'create_deal') {
        const all = await pipelines(workspaceId, ctx)
        const pipeline = all[0]
        const first = [...(pipeline?.stages ?? [])]
          .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
          .find((stage) => (stage.kind ?? 'open') === 'open')
        if (!pipeline || !first) throw new AskCrmActionError(409, 'PIPELINE_MISSING')
        proposal = {
          ...base,
          summary: {
            dealName: intent.name,
            dealId: null,
            fromStage: null,
            toStage: first.name,
            fromAmountMinor: null,
            toAmountMinor: intent.amountMinor,
            currency: intent.amountMinor ? 'RUB' : null,
          },
          command: {
            type: 'create',
            object: 'deal',
            body: {
              name: intent.name,
              pipelineId: pipeline.id,
              stageId: first.id,
              ...(intent.amountMinor ? { amountMinor: intent.amountMinor, currency: 'RUB' } : {}),
            },
          },
          dealVersion: null,
        }
      } else {
        const deal = await findDeal(workspaceId, intent.deal, ctx)
        const all = await pipelines(workspaceId, ctx)
        const stages = all.find((pipeline) => pipeline.id === deal.pipelineId)?.stages ?? []
        const summary: AskCrmProposalSummary = {
          dealName: deal.name,
          dealId: deal.id,
          fromStage: stageName(all, deal.stageId),
          toStage: null,
          fromAmountMinor: deal.amountMinor,
          toAmountMinor: null,
          currency: deal.currency,
        }
        let body: Record<string, unknown>
        if (intent.type === 'set_deal_amount') {
          summary.toAmountMinor = intent.amountMinor
          summary.currency = deal.currency ?? 'RUB'
          body = { amountMinor: intent.amountMinor, currency: deal.currency ?? 'RUB' }
        } else {
          const target =
            intent.type === 'close_deal'
              ? stages.find((stage) => stage.kind === intent.outcome)
              : (stages.find((stage) => norm(stage.name) === norm(intent.stage)) ??
                stages.find((stage) => norm(stage.name).startsWith(norm(intent.stage))))
          if (!target) throw new AskCrmActionError(404, 'STAGE_NOT_FOUND')
          if (target.id === deal.stageId) throw new AskCrmActionError(409, 'ALREADY_THERE')
          summary.toStage = target.name
          body = { stageId: target.id }
        }
        proposal = {
          ...base,
          summary,
          command: {
            type: 'update',
            object: 'deal',
            id: deal.id,
            body: { ...body, version: deal.version },
          },
          dealVersion: deal.version,
        }
      }
      await save(workspaceId, proposal)
      return proposal
    },

    /** The person said yes: the exact change runs once, as Ask's change confirmed by them. */
    async confirm(workspaceId: string, actorId: string, id: string, context: AskCrmContext) {
      const proposal = await load(workspaceId, id, actorId)
      if (proposal.status === 'confirmed') return { proposal, result: null }
      if (proposal.status !== 'proposed') throw new AskCrmActionError(409, 'PROPOSAL_CLOSED')
      const at = deps.now()
      if (at.toISOString() > proposal.expiresAt) {
        await save(workspaceId, { ...proposal, status: 'expired', decidedAt: at.toISOString() })
        throw new AskCrmActionError(409, 'PROPOSAL_EXPIRED')
      }
      const ctx = context({
        origin: 'AI',
        confirmed: true,
        correlationId: proposal.id,
        idempotencyKey: `askcrm_${proposal.id}`,
        route: `ask crm confirm ${proposal.id}`,
      })
      try {
        const result = await deps.records.run(workspaceId, proposal.command, ctx)
        const done = { ...proposal, status: 'confirmed' as const, decidedAt: at.toISOString() }
        await save(workspaceId, done)
        return { proposal: done, result: result.body }
      } catch (error) {
        const code =
          error instanceof NativeRecordFailure
            ? error.code === 'VERSION_CONFLICT'
              ? 'DEAL_CHANGED'
              : error.code
            : null
        if (!code) throw error
        await save(workspaceId, {
          ...proposal,
          status: 'failed',
          decidedAt: at.toISOString(),
          failure: code,
        })
        throw new AskCrmActionError(409, code)
      }
    },

    /** The person said no: the proposal is closed and the CRM stays as it was. */
    async reject(workspaceId: string, actorId: string, id: string) {
      const proposal = await load(workspaceId, id, actorId)
      if (proposal.status !== 'proposed') throw new AskCrmActionError(409, 'PROPOSAL_CLOSED')
      const done = { ...proposal, status: 'rejected' as const, decidedAt: deps.now().toISOString() }
      await save(workspaceId, done)
      return done
    },
  }
}
