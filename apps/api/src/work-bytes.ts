import { inflateRawSync } from 'node:zlib'
import type { ExportFormat } from '@aera/domain'

export type ParsedTable = { headers: string[]; rows: string[][] }

const XLS = [0xd0, 0xcf, 0x11, 0xe0]

/** Imports are single-job, in-memory. Bound cardinality before allocating parsed rows. */
export const MAX_WORK_IMPORT_ROWS = 50_000
const MAX_IMPORT_COLUMNS = 256
const MAX_XLSX_SHARED_STRINGS = 100_000

export function isLegacyXls(bytes: Uint8Array) {
  return XLS.every((byte, index) => bytes[index] === byte)
}

/** Header names are keys in the Work mapping. Never choose a different row as header or
 * silently bind a repeated name to the last column of a user's CRM import.
 */
function validateImportHeaders(headers: readonly string[]) {
  if (headers.every((header) => !header)) throw new Error('HEADER_MISSING')
  const names = headers.map((header) => header.trim().toLowerCase().replace(/\s+/g, ' ')).filter(Boolean)
  if (new Set(names).size !== names.length) throw new Error('HEADER_DUPLICATE')
}

export function parseCsv(text: string): ParsedTable {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const delimiter = detectCsvDelimiter(source)
  const table = parseDelimited(source, delimiter)
  const headers = (table[0] ?? []).map((cell) => cell.trim())
  validateImportHeaders(headers)
  return { headers, rows: table.slice(1).filter((row) => row.some((cell) => cell.trim())) }
}

export function mapRows(table: ParsedTable, mapping: Record<string, string>) {
  const index = new Map(table.headers.map((header, position) => [header, position]))
  return table.rows.map((row) => {
    const values: Record<string, string> = {}
    for (const [field, header] of Object.entries(mapping)) {
      const at = index.get(header)
      values[field] = at == null ? '' : (row[at] ?? '').trim()
    }
    return values
  })
}

export function encodeTable(format: ExportFormat, columns: string[], rows: string[][]) {
  if (format === 'csv') {
    const lines = [columns, ...rows].map((row) => row.map(csvCell).join(','))
    return {
      bytes: Buffer.from(lines.join('\n'), 'utf8'),
      contentType: 'text/csv; charset=utf-8',
      extension: 'csv',
    }
  }
  const sheet = sheetXml(columns, rows)
  const bytes = zipStored([
    ['[Content_Types].xml', contentTypes()],
    ['_rels/.rels', packageRelationships()],
    ['xl/workbook.xml', workbookXml()],
    ['xl/_rels/workbook.xml.rels', workbookRelationships()],
    ['xl/worksheets/sheet1.xml', sheet],
  ])
  return {
    bytes,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extension: 'xlsx',
  }
}

export function parseXlsx(bytes: Uint8Array): ParsedTable {
  const entries = readZip(bytes)
  const name = [...entries.keys()].find((entry) => /^xl\/worksheets\/sheet\d+\.xml$/.test(entry))
  const sheet = name ? entries.get(name) : undefined
  if (!sheet) throw new Error('XLSX_SHEET_MISSING')
  const strings = entries.get('xl/sharedStrings.xml')
  const shared = strings ? sharedStrings(new TextDecoder().decode(strings)) : []
  const table = sheetRows(new TextDecoder().decode(sheet), shared)
  const headers = (table[0] ?? []).map((cell) => cell.trim())
  validateImportHeaders(headers)
  return { headers, rows: table.slice(1).filter((row) => row.some((cell) => cell.trim())) }
}

/** Count delimiters only outside quoted fields in the first logical CSV record. */
function detectCsvDelimiter(text: string): ',' | ';' {
  let commas = 0
  let semicolons = 0
  let inQuotes = false
  let atStart = true
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? ''
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') i += 1
        else inQuotes = false
      }
      continue
    }
    if (char === '"' && atStart) {
      inQuotes = true
      atStart = false
    } else if (char === ',' || char === ';') {
      if (char === ',') commas += 1
      else semicolons += 1
      atStart = true
    } else if (char === '\n' || char === '\r') {
      break
    } else atStart = false
  }
  return semicolons > commas ? ';' : ','
}

/** RFC-4180 style finite-state parser; malformed quoting must never shift customer fields. */
function parseDelimited(text: string, delimiter: string) {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let state: 'start' | 'plain' | 'quoted' | 'closed' = 'start'
  const pushCell = () => {
    if (row.length >= MAX_IMPORT_COLUMNS) throw new Error('IMPORT_COLUMN_LIMIT')
    row.push(cell)
    cell = ''
    state = 'start'
  }
  const pushRow = () => {
    if (rows.length >= MAX_WORK_IMPORT_ROWS + 1) throw new Error('IMPORT_ROW_LIMIT')
    rows.push(row)
    row = []
  }
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? ''
    if (state === 'quoted') {
      if (char === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 1 }
        else state = 'closed'
      } else cell += char
      continue
    }
    if (char === delimiter) { pushCell(); continue }
    if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i += 1
      pushCell()
      pushRow()
      continue
    }
    if (char === '"') {
      if (state !== 'start') throw new Error('CSV_UNREADABLE')
      state = 'quoted'
      continue
    }
    if (state === 'closed') throw new Error('CSV_UNREADABLE')
    cell += char
    state = 'plain'
  }
  if (state === 'quoted') throw new Error('CSV_UNREADABLE')
  if (cell.length > 0 || row.length > 0 || state === 'closed') {
    pushCell()
    pushRow()
  }
  return rows
}

/** Spreadsheet-safe CSV: external record values must never become formulas on opening export.
 * Apostrophe is intentional and affects only the downloaded CSV, never canonical records.
 */
function csvCell(value: string) {
  // A formula may be hidden behind leading whitespace, NUL, Unicode BOM or zero-width space.
  const dangerous = /^[\u0000-\u0020\u007f\u00a0\u200b\u2028\u2029\ufeff]*[=+\-@]/u.test(value)
  const safe = dangerous ? `'${value}` : value
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

/** XML 1.0 forbids C0 controls (except tab/LF/CR), lone surrogates and FFFE/FFFF.
 * Replace invalid code points before writing OOXML; retain valid astral Unicode.
 */
const INVALID_XML_CHAR = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/gu

function xml(value: string) {
  return value
    .replace(INVALID_XML_CHAR, '\uFFFD')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function sheetXml(columns: string[], rows: string[][]) {
  const all = [columns, ...rows]
  const body = all
    .map((row, index) => {
      const cells = row
        .map(
          (value, column) =>
            `<c r="${columnName(column)}${index + 1}" t="inlineStr"><is><t>${xml(value)}</t></is></c>`,
        )
        .join('')
      return `<row r="${index + 1}">${cells}</row>`
    })
    .join('')
  return `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`
}

function columnName(index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= 16_384) throw new Error('XLSX_COLUMN_LIMIT')
  let value = index + 1
  let name = ''
  while (value > 0) {
    value -= 1
    name = String.fromCharCode(65 + (value % 26)) + name
    value = Math.floor(value / 26)
  }
  return name
}

function contentTypes() {
  return `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
}

function workbookXml() {
  return `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Export" sheetId="1" r:id="rId1"/></sheets></workbook>`
}

/** An XLSX part must be discoverable through package and workbook relationships. */
function packageRelationships() {
  return '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
}

function workbookRelationships() {
  return '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
}

/** ZIP stored records require the CRC32 of each uncompressed part in BOTH headers. */
function zipCrc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function zipStored(files: Array<[string, string]>) {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [name, contents] of files) {
    const data = Buffer.from(contents, 'utf8')
    const nameBytes = Buffer.from(name, 'utf8')
    const checksum = zipCrc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    parts.push(local, nameBytes, data)
    const dir = Buffer.alloc(46)
    dir.writeUInt32LE(0x02014b50, 0)
    dir.writeUInt16LE(20, 4)
    dir.writeUInt16LE(20, 6)
    dir.writeUInt32LE(checksum, 16)
    dir.writeUInt32LE(data.length, 20)
    dir.writeUInt32LE(data.length, 24)
    dir.writeUInt16LE(nameBytes.length, 28)
    dir.writeUInt32LE(offset, 42)
    central.push(dir, nameBytes)
    offset += local.length + nameBytes.length + data.length
  }
  const centralBytes = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralBytes.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, centralBytes, end])
}

const MAX_IMPORT_FILE_BYTES = 5_000_000

/** Avoid Buffer's permissive base64 decoder: corrupt or noncanonical uploads must not
 * be interpreted as different customer records. Reject before allocating >5 MB.
 */
export function decodeImportBase64(value: unknown): Buffer {
  const maxEncodedLength = Math.ceil(MAX_IMPORT_FILE_BYTES / 3) * 4
  if (
    typeof value !== 'string' ||
    value.length < 4 ||
    value.length > maxEncodedLength ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  ) throw new Error('IMPORT_BASE64_INVALID')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length < 1 || bytes.length > MAX_IMPORT_FILE_BYTES || bytes.toString('base64') !== value)
    throw new Error('IMPORT_BASE64_INVALID')
  return bytes
}
const MAX_XLSX_ENTRY_BYTES = 16 * 1024 * 1024
const MAX_XLSX_TOTAL_BYTES = 24 * 1024 * 1024
const MAX_XLSX_ENTRIES = 128

/** Read the ZIP central directory so valid Excel data-descriptor archives are supported.
 * Only worksheet/shared-string XML is inflated; the remaining entries are validated
 * against the declared size budgets without allocating their contents.
 */
function readZip(bytes: Uint8Array, wanted: (name: string) => boolean = isXlsxPart) {
  if (bytes.byteLength > MAX_IMPORT_FILE_BYTES) throw new Error('XLSX_COMPRESSED_LIMIT')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const decoder = new TextDecoder()

  // The End of Central Directory can be followed by a ZIP comment (up to 65,535 bytes).
  let directoryEnd = -1
  for (let position = bytes.length - 22; position >= Math.max(0, bytes.length - 22 - 65_535); position--) {
    if (view.getUint32(position, true) === 0x06054b50 &&
        position + 22 + view.getUint16(position + 20, true) === bytes.length) {
      directoryEnd = position
      break
    }
  }
  if (directoryEnd < 0) throw new Error('XLSX_CENTRAL_DIRECTORY_MISSING')
  if (view.getUint16(directoryEnd + 4, true) !== 0 || view.getUint16(directoryEnd + 6, true) !== 0) {
    throw new Error('XLSX_MULTIDISK_UNSUPPORTED')
  }
  const entryCount = view.getUint16(directoryEnd + 10, true)
  const diskEntries = view.getUint16(directoryEnd + 8, true)
  const directorySize = view.getUint32(directoryEnd + 12, true)
  const directoryStart = view.getUint32(directoryEnd + 16, true)
  if (entryCount !== diskEntries || entryCount > MAX_XLSX_ENTRIES ||
      directoryStart + directorySize > directoryEnd) {
    throw new Error('XLSX_DIRECTORY_INVALID')
  }

  const entries = new Map<string, Uint8Array>()
  const seen = new Set<string>()
  let expandedBytes = 0
  let offset = directoryStart
  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > directoryStart + directorySize || view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error('XLSX_DIRECTORY_INVALID')
    }
    const flags = view.getUint16(offset + 8, true)
    const method = view.getUint16(offset + 10, true)
    const compressedSize = view.getUint32(offset + 20, true)
    const uncompressedSize = view.getUint32(offset + 24, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const disk = view.getUint16(offset + 34, true)
    const localOffset = view.getUint32(offset + 42, true)
    const nextOffset = offset + 46 + nameLength + extraLength + commentLength
    // ZIP64, encrypted, split archives and unsupported compression methods are rejected.
    if (nameLength === 0 || nextOffset > directoryStart + directorySize || disk !== 0 ||
        (flags & 0x0041) !== 0 || (method !== 0 && method !== 8) ||
        compressedSize === 0xffffffff || uncompressedSize === 0xffffffff ||
        localOffset === 0xffffffff) {
      throw new Error('XLSX_DIRECTORY_INVALID')
    }
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength))
    if (seen.has(name)) throw new Error('XLSX_DUPLICATE_ENTRY')
    seen.add(name)
    if (localOffset + 30 > directoryStart || view.getUint32(localOffset, true) !== 0x04034b50 ||
        view.getUint16(localOffset + 8, true) !== method) throw new Error('XLSX_INVALID_ENTRY')

    const localNameLength = view.getUint16(localOffset + 26, true)
    const localExtraLength = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    if (dataStart > directoryStart || compressedSize > directoryStart - dataStart ||
        decoder.decode(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength)) !== name) {
      throw new Error('XLSX_INVALID_ENTRY')
    }
    const remaining = Math.min(MAX_XLSX_ENTRY_BYTES, MAX_XLSX_TOTAL_BYTES - expandedBytes)
    if (uncompressedSize > remaining) throw new Error('XLSX_EXPANDED_LIMIT')
    expandedBytes += uncompressedSize
    // Ignore irrelevant Office parts, but still account for their advertised size.
    if (wanted(name)) {
      const compressed = bytes.subarray(dataStart, dataStart + compressedSize)
      const value = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(1, remaining) })
      if (value.byteLength !== uncompressedSize) throw new Error('XLSX_UNCOMPRESSED_SIZE_MISMATCH')
      entries.set(name, value)
    }
    offset = nextOffset
  }
  if (offset !== directoryStart + directorySize) throw new Error('XLSX_DIRECTORY_INVALID')
  return entries
}

function sharedStrings(xmlText: string) {
  const strings: string[] = []
  for (const item of xmlText.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    if (strings.length >= MAX_XLSX_SHARED_STRINGS) throw new Error('XLSX_SHARED_STRINGS_LIMIT')
    const parts = [...(item[1] ?? '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
    strings.push(parts.map((match) => unescape(match[1] ?? '')).join(''))
  }
  return strings
}

const MAX_SHEET_COLUMNS = MAX_IMPORT_COLUMNS

/** Excel omits empty cells: the OOXML "r" coordinate is authoritative for field alignment. */
function sheetColumnIndex(attributes: string): number | null {
  const match = /\br=(["'])([A-Z]{1,3})[1-9]\d*\1/i.exec(attributes)
  if (!match) return null
  let position = 0
  for (const character of match[2]!.toUpperCase()) {
    position = position * 26 + character.charCodeAt(0) - 64
  }
  if (position < 1 || position > MAX_SHEET_COLUMNS) throw new Error('XLSX_COLUMN_LIMIT')
  return position - 1
}

function sheetRows(xmlText: string, strings: readonly string[]) {
  const rows: string[][] = []
  for (const row of xmlText.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    if (rows.length >= MAX_WORK_IMPORT_ROWS + 1) throw new Error('IMPORT_ROW_LIMIT')
    const cells: string[] = []
    const used = new Set<number>()
    let nextColumn = 0
    for (const cell of (row[1] ?? '').matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cell[1] ?? ''
      const body = cell[2] ?? ''
      const column = sheetColumnIndex(attrs) ?? nextColumn
      if (column >= MAX_SHEET_COLUMNS) throw new Error('XLSX_COLUMN_LIMIT')
      if (used.has(column)) throw new Error('XLSX_DUPLICATE_CELL')
      used.add(column)
      nextColumn = column + 1
      const type = /t="([^"]+)"/.exec(attrs)?.[1]
      const value = type === 'inlineStr'
        ? [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
            .map((match) => unescape(match[1] ?? ''))
            .join('')
        : (() => {
            const raw = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? ''
            return type === 's' ? (strings[Number(raw)] ?? '') : unescape(raw)
          })()
      while (cells.length < column) cells.push('')
      cells[column] = value
    }
    rows.push(cells)
  }
  return rows
}

function unescape(value: string) {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

function isXlsxPart(name: string) {
  return name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(name)
}

/** Paragraph text of a .docx (word/document.xml): one line per paragraph, list markers kept as «- ». */
export function docxText(bytes: Uint8Array): string {
  const entries = readZip(bytes, (name) => name === 'word/document.xml')
  const xml = entries.get('word/document.xml')
  if (!xml) throw new Error('DOCX_DOCUMENT_MISSING')
  const source = new TextDecoder().decode(xml)
  const lines: string[] = []
  for (const paragraph of source.split(/<\/w:p>/)) {
    const list = /<w:numPr[\s/>]/.test(paragraph)
    const text = [...paragraph.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)]
      .map((m) => unescape(m[1] ?? ''))
      .join('')
      .trim()
    if (text) lines.push(list ? `- ${text}` : text)
  }
  return lines.join('\n')
}

/** Test seam: a stored (uncompressed) zip from text entries. */
export function zipStoredForTest(files: Array<[string, string]>): Uint8Array {
  return zipStored(files)
}
