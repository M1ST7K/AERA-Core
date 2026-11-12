import { pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { workspaces } from './schema'

/** The workspace's own legal details printed on its quotes and invoices («реквизиты продавца»). */
export const sellerProfiles = pgTable('seller_profiles', {
  workspaceId: text('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  legalName: text('legal_name').notNull(),
  taxId: text('tax_id'),
  kpp: text('kpp'),
  ogrn: text('ogrn'),
  address: text('address'),
  bankName: text('bank_name'),
  bik: text('bik'),
  account: text('account'),
  correspondentAccount: text('correspondent_account'),
  signer: text('signer'),
  vatNote: text('vat_note'),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
})
