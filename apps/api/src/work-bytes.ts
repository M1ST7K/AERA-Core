import { inflateRawSync } from 'node:zlib'
import type { ExportFormat } from '@aera/domain'

export type ParsedTable = { headers: string[]; rows: string[][] }

const XLS = [0xd0, 0xcf, 0x11, 0xe0]

export function isLegacyXls(bytes: Uint8Array) {
  return XLS.every((byte, index) => bytes[index] === byte)
}

export function parseCsv(text: string): ParsedTable {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const first = source.split(/\r?\n/, 1)[0] ?? ''
  const delimiter = (first.match(/;/g) ?? []).length > (first.match(/,/g) ?? []).length ? ';' : ','
  const table = parseDelimited(source, delimiter).filter((row) => row.some((cell) => cell.trim()))
  const headers = (table[0] ?? []).map((cell) => cell.trim())
  return { headers, rows: table.slice(1) }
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
    ['xl/workbook.xml', workbookXml()],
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
  return { headers, rows: table.slice(1).filter((row) => row.some((cell) => cell.trim())) }
}

function parseDelimited(text: string, delimiter: string) {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? ''
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i += 1
        } else quoted = false
      } else cell += char
      continue
    }
    if (char === '"') {
      quoted = true
      continue
    }
    if (char === delimiter) {
      row.push(cell)
      cell = ''
      continue
    }
    if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i += 1
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      continue
    }
    cell += char
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

function csvCell(value: string) {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

function xml(value: string) {
  return value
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
  return String.fromCharCode(65 + index)
}

function contentTypes() {
  return `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
}

function workbookXml() {
  return `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Export" sheetId="1" r:id="rId1"/></sheets></workbook>`
}

function zipStored(files: Array<[string, string]>) {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [name, contents] of files) {
    const data = Buffer.from(contents, 'utf8')
    const nameBytes = Buffer.from(name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    parts.push(local, nameBytes, data)
    const dir = Buffer.alloc(46)
    dir.writeUInt32LE(0x02014b50, 0)
    dir.writeUInt16LE(20, 4)
    dir.writeUInt16LE(20, 6)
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

function readZip(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const entries = new Map<string, Uint8Array>()
  let offset = 0
  const decoder = new TextDecoder()
  while (offset + 30 <= bytes.length && view.getUint32(offset, true) === 0x04034b50) {
    const method = view.getUint16(offset + 8, true)
    const compressedSize = view.getUint32(offset + 18, true)
    const nameLength = view.getUint16(offset + 26, true)
    const extraLength = view.getUint16(offset + 28, true)
    const nameStart = offset + 30
    const dataStart = nameStart + nameLength + extraLength
    const name = decoder.decode(bytes.slice(nameStart, nameStart + nameLength))
    const compressed = bytes.slice(dataStart, dataStart + compressedSize)
    if (method === 0) entries.set(name, compressed)
    else if (method === 8) entries.set(name, inflateRawSync(compressed))
    else throw new Error('ZIP_METHOD')
    offset = dataStart + compressedSize
  }
  return entries
}

function sharedStrings(xmlText: string) {
  return [...xmlText.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((item) =>
    [...(item[1] ?? '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
      .map((match) => unescape(match[1] ?? ''))
      .join(''),
  )
}

function sheetRows(xmlText: string, strings: readonly string[]) {
  const rows: string[][] = []
  for (const row of xmlText.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = []
    for (const cell of (row[1] ?? '').matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cell[1] ?? ''
      const body = cell[2] ?? ''
      const type = /t="([^"]+)"/.exec(attrs)?.[1]
      if (type === 'inlineStr') {
        cells.push(
          [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
            .map((match) => unescape(match[1] ?? ''))
            .join(''),
        )
      } else {
        const raw = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? ''
        cells.push(type === 's' ? (strings[Number(raw)] ?? '') : unescape(raw))
      }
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
