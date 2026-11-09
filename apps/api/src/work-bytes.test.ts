import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { decodeImportBase64, encodeTable, MAX_WORK_IMPORT_ROWS, parseCsv, parseXlsx } from './work-bytes'

type ZipItem = { name: string; payload: Buffer; compress?: boolean; descriptor?: boolean; advertisedSize?: number }
function zip(items: ZipItem[]) {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const item of items) {
    const name = Buffer.from(item.name)
    const stored = item.compress ? deflateRawSync(item.payload) : item.payload
    const flags = item.descriptor ? 8 : 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(item.compress ? 8 : 0, 8)
    if (!item.descriptor) {
      local.writeUInt32LE(stored.length, 18)
      local.writeUInt32LE(item.payload.length, 22)
    }
    local.writeUInt16LE(name.length, 26)
    const descriptor = Buffer.alloc(item.descriptor ? 16 : 0)
    if (item.descriptor) {
      descriptor.writeUInt32LE(0x08074b50, 0)
      descriptor.writeUInt32LE(stored.length, 8)
      descriptor.writeUInt32LE(item.payload.length, 12)
    }
    const dir = Buffer.alloc(46)
    dir.writeUInt32LE(0x02014b50, 0)
    dir.writeUInt16LE(20, 4)
    dir.writeUInt16LE(20, 6)
    dir.writeUInt16LE(flags, 8)
    dir.writeUInt16LE(item.compress ? 8 : 0, 10)
    dir.writeUInt32LE(stored.length, 20)
    dir.writeUInt32LE(item.advertisedSize ?? item.payload.length, 24)
    dir.writeUInt16LE(name.length, 28)
    dir.writeUInt32LE(offset, 42)
    parts.push(local, name, stored, descriptor)
    central.push(dir, name)
    offset += local.length + name.length + stored.length + descriptor.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(items.length, 8)
  end.writeUInt16LE(items.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, directory, end])
}

const worksheet = Buffer.from('<worksheet><sheetData><row><c t="inlineStr"><is><t>name</t></is></c></row><row><c t="inlineStr"><is><t>Ada</t></is></c></row></sheetData></worksheet>')

/** Independent ZIP directory/header assertions; Core's parseXlsx intentionally tolerates broken CRCs. */
function independentCrc(bytes: Buffer) {
  const table = Array.from({ length: 256 }, (_, start) => {
    let value = start
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
    return value >>> 0
  })
  let crc = 0xffffffff
  for (const byte of bytes) crc = table[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function independentlyVerifyStoredZip(bytes: Buffer) {
  const eocd = bytes.length - 22
  expect(bytes.readUInt32LE(eocd)).toBe(0x06054b50)
  const count = bytes.readUInt16LE(eocd + 10)
  let cursor = bytes.readUInt32LE(eocd + 16)
  const entries = new Map<string, string>()
  for (let index = 0; index < count; index++) {
    expect(bytes.readUInt32LE(cursor)).toBe(0x02014b50)
    expect(bytes.readUInt16LE(cursor + 10)).toBe(0) // stored; not DEFLATE
    const expectedCrc = bytes.readUInt32LE(cursor + 16)
    const size = bytes.readUInt32LE(cursor + 20)
    const nameSize = bytes.readUInt16LE(cursor + 28)
    const extraSize = bytes.readUInt16LE(cursor + 30)
    const commentSize = bytes.readUInt16LE(cursor + 32)
    const start = bytes.readUInt32LE(cursor + 42)
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameSize).toString('utf8')
    expect(bytes.readUInt32LE(start)).toBe(0x04034b50)
    expect(bytes.readUInt16LE(start + 8)).toBe(0)
    expect(bytes.readUInt32LE(start + 14)).toBe(expectedCrc)
    expect(bytes.readUInt32LE(start + 18)).toBe(size)
    const localNameLength = bytes.readUInt16LE(start + 26)
    const localExtraLength = bytes.readUInt16LE(start + 28)
    expect(bytes.subarray(start + 30, start + 30 + localNameLength).toString('utf8')).toBe(name)
    const dataStart = start + 30 + localNameLength + localExtraLength
    const data = bytes.subarray(dataStart, dataStart + size)
    expect(data.length).toBe(size)
    expect(independentCrc(data)).toBe(expectedCrc)
    entries.set(name, data.toString('utf8'))
    cursor += 46 + nameSize + extraSize + commentSize
  }
  expect(cursor).toBe(eocd)
  return entries
}

describe('XLSX Core import ZIP boundary', () => {
  it('exports a standards-addressable XLSX with valid independent ZIP CRCs', () => {
    expect(independentCrc(Buffer.from('123456789'))).toBe(0xcbf43926)
    const exported = encodeTable('xlsx', ['name', 'email'], [['Ada', 'ada@example.com']])
    const entries = independentlyVerifyStoredZip(exported.bytes)
    expect([...entries.keys()]).toEqual([
      '[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels', 'xl/worksheets/sheet1.xml',
    ])
    expect(entries.get('[Content_Types].xml')).toContain('Extension="rels"')
    expect(entries.get('_rels/.rels')).toContain('Target="xl/workbook.xml"')
    expect(entries.get('xl/_rels/workbook.xml.rels')).toContain('Target="worksheets/sheet1.xml"')
    expect(entries.get('xl/_rels/workbook.xml.rels')).toContain('Id="rId1"')
    expect(entries.get('xl/workbook.xml')).toContain('r:id="rId1"')
    expect(parseXlsx(exported.bytes).rows).toEqual([['Ada', 'ada@example.com']])
  })
  it.each([false, true])('handles central-directory XLSX descriptor=%s', (descriptor) => {
    for (const compress of [false, true]) {
      const bytes = zip([{ name: 'xl/worksheets/sheet1.xml', payload: worksheet, compress, descriptor }])
      expect(parseXlsx(bytes)).toEqual({ headers: ['name'], rows: [['Ada']] })
    }
  })
  it('fails closed on truncated central directory', () => {
    const data = zip([{ name: 'xl/worksheets/sheet1.xml', payload: worksheet }])
    expect(() => parseXlsx(data.subarray(0, data.length - 1))).toThrow('XLSX_CENTRAL_DIRECTORY_MISSING')
  })
  it('rejects zip bombs before inflation', () => {
    const bytes = zip([{ name: 'xl/worksheets/sheet1.xml', payload: worksheet, compress: true, advertisedSize: 50_000_000 }])
    expect(() => parseXlsx(bytes)).toThrow('XLSX_EXPANDED_LIMIT')
  })
  it('never trusts the declared uncompressed size, including zero', () => {
    for (const advertisedSize of [0, worksheet.length + 50]) {
      const bytes = zip([{ name: 'xl/worksheets/sheet1.xml', payload: worksheet, compress: true, advertisedSize }])
      expect(() => parseXlsx(bytes)).toThrow()
    }
  })
  it('rejects archives over the entry budget', () => {
    const bytes = zip(Array.from({ length: 129 }, (_, i) => ({ name: 'x' + i, payload: Buffer.from('x') })))
    expect(() => parseXlsx(bytes)).toThrow('XLSX_DIRECTORY_INVALID')
  })
  it('preserves sparse cell coordinates instead of silently shifting imported fields', () => {
    const sparse = Buffer.from('<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>name</t></is></c><c r="B1" t="inlineStr"><is><t>phone</t></is></c><c r="C1" t="inlineStr"><is><t>email</t></is></c></row><row><c r="A2" t="inlineStr"><is><t>Ada</t></is></c><c r="C2" t="inlineStr"><is><t>ada@example.com</t></is></c></row></sheetData></worksheet>')
    const data = zip([{ name: 'xl/worksheets/sheet1.xml', payload: sparse, compress: true, descriptor: true }])
    expect(parseXlsx(data)).toEqual({ headers: ['name', 'phone', 'email'], rows: [['Ada', '', 'ada@example.com']] })
  })
  it('does not emit invalid Excel coordinates after column Z', () => {
    const columns = Array.from({ length: 28 }, (_, index) => 'col_' + index)
    const values = Array.from({ length: 28 }, (_, index) => 'value_' + index)
    const result = encodeTable('xlsx', columns, [values])
    expect(parseXlsx(result.bytes)).toEqual({ headers: columns, rows: [values] })
  })
  it('emits valid XML 1.0 characters for user-controlled labels and keeps astral Unicode', () => {
    const dirty = 'A\\u0000\\u000b\\ud800😀\\uffff & <ok>'
    const clean = 'A\\ufffd\\ufffd\\ufffd😀\\ufffd & <ok>'
    const exported = encodeTable('xlsx', ['name'], [[dirty]])
    const sheet = independentlyVerifyStoredZip(exported.bytes).get('xl/worksheets/sheet1.xml') ?? ''
    expect(sheet).toContain('A\\ufffd\\ufffd\\ufffd😀\\ufffd &amp; &lt;ok&gt;')
    expect(sheet).not.toMatch(/[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\ud800-\\udfff\\ufffe\\uffff]/gu)
    expect(parseXlsx(exported.bytes).rows).toEqual([[clean]])
  })
  it('preserves Core-generated XLSX round trip', () => {
    const exported = encodeTable('xlsx', ['name'], [['Ada']])
    expect(parseXlsx(exported.bytes)).toEqual({ headers: ['name'], rows: [['Ada']] })
  })
})


describe('strict CSV import grammar', () => {
  it('detects semicolons outside quoted commas and preserves escaped quotes', () => {
    expect(parseCsv('name;"full, legal, title";email\nAda;"Smith, John, Jr";ada@example.com\n')).toEqual({
      headers: ['name', 'full, legal, title', 'email'],
      rows: [['Ada', 'Smith, John, Jr', 'ada@example.com']],
    })
    expect(parseCsv('name,notes\nAda,"She said ""hello"""\n').rows).toEqual([
      ['Ada', 'She said "hello"'],
    ])
    expect(parseCsv('name,"long\nheading"\nAda,"line1\nline2"\n')).toEqual({
      headers: ['name', 'long\nheading'],
      rows: [['Ada', 'line1\nline2']],
    })
  })
  it('rejects partial and ambiguous quoted CSV instead of binding the wrong field', () => {
    for (const bad of [
      'name,email\n"Ada,ada@example.com',
      'name,email\nAd"a,ada@example.com',
      'name,email\n"Ada"suffix,ada@example.com',
    ]) expect(() => parseCsv(bad)).toThrow('CSV_UNREADABLE')
  })
})

describe('CSV export spreadsheet safety', () => {
  it('neutralizes formula-looking values in headers and records without mutating stored data', () => {
    const values = ['=1+1', '+SUM(A1:A2)', '-2+3', '@SUM(A1)', '  =HYPERLINK("https://invalid.test")', '\t=42', '\ufeff=3', '\u200b=4']
    const columns = ['user supplied', '=unsafe_heading']
    const exported = encodeTable('csv', columns, values.map((value) => [value, 'safe']))
    const contents = exported.bytes.toString('utf8')
    const restored = parseCsv(contents)
    expect(restored.headers).toEqual(['user supplied', "'=unsafe_heading"])
    expect(restored.rows).toEqual(values.map((value) => ["'"+value, 'safe']))
    expect(values[0]).toBe('=1+1')
  })

  it('quotes carriage return and line break inside one CSV cell', () => {
    const exported = encodeTable('csv', ['name'], [['normal\rline\nnext']])
    const restored = parseCsv(exported.bytes.toString('utf8'))
    expect(restored).toEqual({ headers: ['name'], rows: [['normal\rline\nnext']] })
  })
})


describe('unambiguous import column names', () => {
  it('does not reinterpret an empty CSV header as the first data row', () => {
    expect(() => parseCsv(',\nAda,ada@example.com\n')).toThrow('HEADER_MISSING')
  })

  it('rejects duplicate normalized CSV headers instead of binding the last column', () => {
    expect(() => parseCsv('name,email, EMAIL \nAda,first@a.test,second@b.test\n')).toThrow('HEADER_DUPLICATE')
    expect(parseCsv('name,,email\nAda,,ada@example.com\n')).toEqual({
      headers: ['name', '', 'email'],
      rows: [['Ada', '', 'ada@example.com']],
    })
  })

  it('rejects ambiguous XLSX column headings', () => {
    const source = Buffer.from('<worksheet><sheetData><row><c t="inlineStr"><is><t>name</t></is></c><c t="inlineStr"><is><t>name</t></is></c></row><row><c t="inlineStr"><is><t>Ada</t></is></c><c t="inlineStr"><is><t>Grace</t></is></c></row></sheetData></worksheet>')
    const bytes = zip([{ name: 'xl/worksheets/sheet1.xml', payload: source, compress: true }])
    expect(() => parseXlsx(bytes)).toThrow('HEADER_DUPLICATE')
  })
})

describe('canonical base64 import transport', () => {
  it('accepts canonical padded content and the exact 5,000,000-byte source boundary', () => {
    expect(decodeImportBase64('Zg==').toString('utf8')).toBe('f')
    expect(decodeImportBase64('Zm8=').toString('utf8')).toBe('fo')
    expect(decodeImportBase64('Zm9v').toString('utf8')).toBe('foo')
    const raw = Buffer.alloc(5_000_000, 0x61)
    expect(decodeImportBase64(raw.toString('base64')).length).toBe(raw.length)
  })

  it('rejects malformed, noncanonical, padded and oversize input before importing', () => {
    for (const bad of [undefined, null, '', 'Zg=', 'Zg===', 'Zg==\\n', 'Zg== ', 'Zg-=', 'Zh==', '////\n', '💥']) {
      expect(() => decodeImportBase64(bad)).toThrow('IMPORT_BASE64_INVALID')
    }
    expect(() => decodeImportBase64(Buffer.alloc(5_000_001).toString('base64'))).toThrow('IMPORT_BASE64_INVALID')
  })
})

describe('bounded import parsing before allocation', () => {
  it('rejects CSV row and column bombs before constructing unbounded arrays', () => {
    expect(() => parseCsv('name\n' + 'Ada\n'.repeat(MAX_WORK_IMPORT_ROWS + 1))).toThrow('IMPORT_ROW_LIMIT')
    expect(() => parseCsv('name,' + 'x,'.repeat(256))).toThrow('IMPORT_COLUMN_LIMIT')
  })

  it('rejects XLSX worksheet row bombs even with tiny compressed bodies', () => {
    const payload = Buffer.from(
      '<worksheet><sheetData>' +
      // One header plus MAX_WORK_IMPORT_ROWS data rows is valid; the next row must fail.
      '<row><c t="inlineStr"><is><t>x</t></is></c></row>'.repeat(MAX_WORK_IMPORT_ROWS + 2) +
      '</sheetData></worksheet>',
    )
    const bytes = zip([{ name: 'xl/worksheets/sheet1.xml', payload, compress: true }])
    expect(() => parseXlsx(bytes)).toThrow('IMPORT_ROW_LIMIT')
  })
})
