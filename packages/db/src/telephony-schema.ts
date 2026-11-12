import { pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

/** Which PBX extension (внутренний номер) belongs to which AERA user, for click-to-call and screen pop. */
export const telephonyExtensions = pgTable(
  'telephony_extensions',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    extension: text('extension').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] })],
)
