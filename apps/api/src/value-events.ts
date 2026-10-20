import { randomUUID } from 'node:crypto'
import type { ValueEventKind } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'

export type ValueEventInput = {
  actorId: string
  kind: ValueEventKind
  targetType: string
  targetId: string
  at: Date
  details?: Record<string, string | number | boolean | null>
}

/** Server-side funnel/value events. Never records IP, user-agent, or prompt text. */
export async function recordValueEvent(
  repo: Pick<WorkspaceRepository, 'appendAudit'>,
  input: ValueEventInput,
): Promise<void> {
  await repo.appendAudit({
    id: `value_event:${input.kind}:${randomUUID()}`,
    actorId: input.actorId,
    action: 'value_event_recorded',
    targetType: input.targetType,
    targetId: input.targetId,
    at: input.at.toISOString(),
    details: { ...input.details, kind: input.kind },
  })
}
