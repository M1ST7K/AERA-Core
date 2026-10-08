import * as authSchema from './auth-schema'
import * as businessSchema from './schema'

/** Single runtime schema used by PGlite, PostgreSQL and database adapter types. */
export const allSchema = {
  ...businessSchema,
  ...authSchema,
}

export type AeraSchema = typeof allSchema
