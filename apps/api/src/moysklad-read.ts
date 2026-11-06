/** Fixed read-only MoySklad API catalogue is shared by Core worker and API. */
export {
  MOYSKLAD_READ_COLLECTIONS,
  MOYSKLAD_READER_LIMIT,
  moyskladCollection,
  moyskladPositionsPath,
  normalizeMoyskladArchiveRow,
} from '@aera/connector-presets'
export type { MoySkladReadCollection } from '@aera/connector-presets'
