import {
  assertMarketingEmailEnqueue,
  type MarketingEmailAudience,
  type MarketingEmailDelivery,
  type FeedbackResponse,
  type HealthFactor,
  type LifecycleEffect,
  type LifecycleResource,
  type LifecycleSegment,
  type LifecycleSubject,
  type LifecycleTicket,
  type PortalGrant,
  type ProviderEvent,
  type SegmentMember,
  type TicketMessage,
} from '@aera/domain'

const clone = <T>(value: T): T => structuredClone(value)

export interface CustomerLifecycleRepository {
  getEmailAudience(resourceId: string): Promise<MarketingEmailAudience | undefined>
  saveEmailAudience(row: MarketingEmailAudience): Promise<void>
  /** Atomically records the effect and its frozen recipient set; concurrent replays return the winner. */
  enqueueEmail(
    effect: LifecycleEffect,
    deliveries: MarketingEmailDelivery[],
  ): Promise<LifecycleEffect>
  listEmailDeliveries(effectId: string): Promise<MarketingEmailDelivery[]>
  listSubjects(): Promise<LifecycleSubject[]>
  saveSubject(row: LifecycleSubject): Promise<void>
  listSegments(): Promise<LifecycleSegment[]>
  saveSegment(row: LifecycleSegment): Promise<void>
  listMembers(segmentId: string): Promise<SegmentMember[]>
  replaceMembers(segmentId: string, members: SegmentMember[]): Promise<void>
  addMember(member: SegmentMember): Promise<void>
  listResources(): Promise<LifecycleResource[]>
  getResource(id: string): Promise<LifecycleResource | undefined>
  saveResource(row: LifecycleResource): Promise<void>
  listTickets(): Promise<LifecycleTicket[]>
  saveTicket(row: LifecycleTicket): Promise<void>
  listMessages(ticketId: string): Promise<TicketMessage[]>
  saveMessage(row: TicketMessage): Promise<void>
  listFeedback(): Promise<FeedbackResponse[]>
  saveFeedback(row: FeedbackResponse): Promise<void>
  listHealth(subjectId?: string): Promise<HealthFactor[]>
  saveHealth(row: HealthFactor): Promise<void>
  listEffects(resourceId?: string): Promise<LifecycleEffect[]>
  findEffect(idempotencyKey: string): Promise<LifecycleEffect | undefined>
  saveEffect(row: LifecycleEffect): Promise<void>
  listProviderEvents(resourceId?: string): Promise<ProviderEvent[]>
  saveProviderEvent(row: ProviderEvent): Promise<void>
  savePortalGrant(row: PortalGrant): Promise<void>
  listPublishedArticles(): Promise<LifecycleResource[]>
}

export type LifecycleMemory = {
  emailAudiences: Map<string, MarketingEmailAudience>
  emailDeliveries: MarketingEmailDelivery[]
  subjects: Map<string, LifecycleSubject>
  segments: Map<string, LifecycleSegment>
  members: SegmentMember[]
  resources: Map<string, LifecycleResource>
  tickets: Map<string, LifecycleTicket>
  messages: TicketMessage[]
  feedback: Map<string, FeedbackResponse>
  health: HealthFactor[]
  effects: LifecycleEffect[]
  events: ProviderEvent[]
  portals: PortalGrant[]
}

export function emptyLifecycleMemory(): LifecycleMemory {
  return {
    emailAudiences: new Map(),
    emailDeliveries: [],
    subjects: new Map(),
    segments: new Map(),
    members: [],
    resources: new Map(),
    tickets: new Map(),
    messages: [],
    feedback: new Map(),
    health: [],
    effects: [],
    events: [],
    portals: [],
  }
}

export function memoryLifecycle(state: LifecycleMemory): CustomerLifecycleRepository {
  return {
    getEmailAudience: async (resourceId) => {
      const row = state.emailAudiences.get(resourceId)
      return row ? clone(row) : undefined
    },
    saveEmailAudience: async (row) => {
      state.emailAudiences.set(row.resourceId, clone(row))
    },
    enqueueEmail: async (effect, deliveries) => {
      assertMarketingEmailEnqueue(effect, deliveries)
      const existing = state.effects.find((row) => row.idempotencyKey === effect.idempotencyKey)
      if (existing) return clone(existing)
      state.effects.push(clone(effect))
      state.emailDeliveries.push(...deliveries.map(clone))
      return clone(effect)
    },
    listEmailDeliveries: async (effectId) =>
      state.emailDeliveries.filter((row) => row.effectId === effectId).map(clone),
    listSubjects: async () => [...state.subjects.values()].map(clone),
    saveSubject: async (row) => {
      state.subjects.set(row.id, clone(row))
    },
    listSegments: async () => [...state.segments.values()].map(clone),
    saveSegment: async (row) => {
      state.segments.set(row.id, clone(row))
    },
    listMembers: async (segmentId) =>
      state.members.filter((member) => member.segmentId === segmentId).map(clone),
    replaceMembers: async (segmentId, members) => {
      state.members = [
        ...state.members.filter((member) => member.segmentId !== segmentId),
        ...members.map(clone),
      ]
    },
    addMember: async (member) => {
      state.members = [
        ...state.members.filter(
          (item) => item.segmentId !== member.segmentId || item.subjectId !== member.subjectId,
        ),
        clone(member),
      ]
    },
    listResources: async () => [...state.resources.values()].map(clone),
    getResource: async (id) => {
      const row = state.resources.get(id)
      return row ? clone(row) : undefined
    },
    saveResource: async (row) => {
      state.resources.set(row.id, clone(row))
    },
    listTickets: async () => [...state.tickets.values()].map(clone),
    saveTicket: async (row) => {
      state.tickets.set(row.id, clone(row))
    },
    listMessages: async (ticketId) =>
      state.messages.filter((message) => message.ticketId === ticketId).map(clone),
    saveMessage: async (row) => {
      state.messages.push(clone(row))
    },
    listFeedback: async () => [...state.feedback.values()].map(clone),
    saveFeedback: async (row) => {
      state.feedback.set(row.id, clone(row))
    },
    listHealth: async (subjectId) =>
      state.health.filter((row) => !subjectId || row.subjectId === subjectId).map(clone),
    saveHealth: async (row) => {
      state.health.push(clone(row))
    },
    listEffects: async (resourceId) =>
      state.effects.filter((row) => !resourceId || row.resourceId === resourceId).map(clone),
    findEffect: async (idempotencyKey) => {
      const row = state.effects.find((item) => item.idempotencyKey === idempotencyKey)
      return row ? clone(row) : undefined
    },
    saveEffect: async (row) => {
      const index = state.effects.findIndex((item) => item.idempotencyKey === row.idempotencyKey)
      if (index === -1) state.effects.push(clone(row))
      else state.effects[index] = clone(row)
    },
    listProviderEvents: async (resourceId) =>
      state.events.filter((row) => !resourceId || row.resourceId === resourceId).map(clone),
    saveProviderEvent: async (row) => {
      state.events.push(clone(row))
    },
    savePortalGrant: async (row) => {
      state.portals.push(clone(row))
    },
    listPublishedArticles: async () =>
      [...state.resources.values()]
        .filter((row) => row.kind === 'article' && row.publishState === 'published')
        .map(clone),
  }
}
