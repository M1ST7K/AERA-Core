import { describe, expect, it, vi } from 'vitest'
import { readWazzupLabelContacts } from './wazzup-label-contacts-import'

const contact = (id: string) => ({
  id,
  name: 'Private Customer',
  responsible_user_id: 'salesperson-1',
  contact_data: [{ chat_type: 'whatsapp', chat_id: '79998887766' }],
  uri: '/api/v2/contacts/' + id,
})

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify({ data }), {
    status,
    headers: { 'content-type': 'application/json' },
  })

describe('Wazzup Label customer contact snapshot', () => {
  it('reads paginated customer Bearer contacts with fixed host and read-only method', async () => {
    const urls: string[] = []
    const transport = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url)
      urls.push(target)
      expect(init?.method).toBe('GET')
      expect(init?.redirect).toBe('error')
      expect(init?.headers).toMatchObject({
        authorization: 'Bearer test-customer-access',
        accept: 'application/json',
      })
      return json(
        urls.length === 1
          ? Array.from({ length: 100 }, (_, i) => contact('contact-' + i))
          : [contact('contact-100')],
      )
    })
    const result = await readWazzupLabelContacts('test-customer-access', transport)
    expect(result).toHaveLength(101)
    expect(result[0]).toEqual({
      id: 'contact-0',
      name: 'Private Customer',
      responsibleUserId: 'salesperson-1',
      contactData: [{ chatType: 'whatsapp', chatId: '79998887766' }],
      uri: '/api/v2/contacts/contact-0',
    })
    expect(urls).toEqual([
      'https://tech.wazzup24.com/v2/contacts?offset=0&limit=100',
      'https://tech.wazzup24.com/v2/contacts?offset=100&limit=100',
    ])
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('accepts an empty first page as a successful empty contacts snapshot', async () => {
    const transport = vi.fn<typeof fetch>(async () => json([]))
    expect(await readWazzupLabelContacts('fixture-customer', transport)).toEqual([])
    expect(transport).toHaveBeenCalledOnce()
  })

  it('fails closed on duplication, malformed records, scope denial and oversized body', async () => {
    const badData = [
      [contact('same'), contact('same')],
      [{ id: 'id', name: 'name', contact_data: [] }],
      [{ ...contact('id'), contact_data: [{ chat_type: 'unknown', chat_id: 'id' }] }],
      [null],
      Array.from({ length: 101 }, (_, i) => contact('id-' + i)),
    ]
    for (const data of badData)
      await expect(readWazzupLabelContacts('fixture', async () => json(data))).rejects.toThrow(
        'WAZZUP_CONTACT_IMPORT_FAILED',
      )
    await expect(readWazzupLabelContacts('fixture', async () => json([], 403))).rejects.toThrow(
      'WAZZUP_CONTACT_IMPORT_FAILED',
    )
    await expect(
      readWazzupLabelContacts(
        'fixture',
        async () =>
          new Response('x'.repeat(600_000), {
            headers: { 'content-type': 'application/json' },
          }),
      ),
    ).rejects.toThrow('WAZZUP_CONTACT_IMPORT_FAILED')
  })

  it('rejects truncation after 20 full pages rather than claiming an incomplete import', async () => {
    const transport: ReturnType<typeof vi.fn<typeof fetch>> = vi.fn<typeof fetch>(
      async (_url, _init) =>
        json(
          Array.from({ length: 100 }, (_, i) =>
            contact('id-' + transport.mock.calls.length + '-' + i),
          ),
        ),
    )
    await expect(readWazzupLabelContacts('fixture', transport)).rejects.toThrow(
      'WAZZUP_CONTACT_IMPORT_FAILED',
    )
    expect(transport).toHaveBeenCalledTimes(20)
  })

  it('refuses bad credentials and transport failures before returning partial data', async () => {
    const transport = vi.fn<typeof fetch>(async () => json([contact('okay')]))
    await expect(readWazzupLabelContacts('bad\rBearer', transport)).rejects.toThrow(
      'WAZZUP_CONTACT_IMPORT_FAILED',
    )
    expect(transport).not.toHaveBeenCalled()
    await expect(
      readWazzupLabelContacts('okay', async () => {
        throw new Error('provider-private-details')
      }),
    ).rejects.toThrow('WAZZUP_CONTACT_IMPORT_FAILED')
  })
})
