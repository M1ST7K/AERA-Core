/** Compatibility re-export: the same fixed MoySklad read catalog is shared by
 * the Core API and the Core-only background archive worker. */
export {
  MOYSKLAD_READ_COLLECTIONS,
  MOYSKLAD_READER_LIMIT,
  moyskladCollection,
  moyskladPositionsPath,
  type MoySkladReadCollection,
} from '@aera/connector-rest'
