import { X509Certificate } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createTBankTlsTransport, RUSSIAN_TRUSTED_ROOT_CA_PEM } from './tbank-transport'

describe('T-Bank TLS transport', () => {
  it('pins the published Russian Trusted Root CA', () => {
    const cert = new X509Certificate(RUSSIAN_TRUSTED_ROOT_CA_PEM)
    expect(cert.subject).toContain('CN=Russian Trusted Root CA')
    expect(cert.fingerprint256).toBe(
      'D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31',
    )
    expect(cert.ca).toBe(true)
  })

  it('refuses non-HTTPS targets', async () => {
    await expect(
      createTBankTlsTransport()('http://securepay.tinkoff.ru/v2/Init', {
        method: 'POST',
        body: '{}',
      }),
    ).rejects.toThrow('HTTPS')
  })
})
