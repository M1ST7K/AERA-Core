import { request } from 'node:https'
import { rootCertificates } from 'node:tls'

/** fetch-shaped transport used by every T-Bank client. */
export type TBankHttpsTransport = (url: string, init: RequestInit) => Promise<Response>

/**
 * T-Bank serves securepay.tinkoff.ru with a certificate chained to the Russian Trusted Root CA
 * (Ministry of Digital Development), which is absent from Node's bundled roots. The root is
 * trusted only for T-Bank API calls, never process-wide via NODE_EXTRA_CA_CERTS.
 *
 * Source: https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt
 * SHA-256: D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31
 * Valid until 2032-02-27.
 */
export const RUSSIAN_TRUSTED_ROOT_CA_PEM = `
-----BEGIN CERTIFICATE-----
MIIFwjCCA6qgAwIBAgICEAAwDQYJKoZIhvcNAQELBQAwcDELMAkGA1UEBhMCUlUx
PzA9BgNVBAoMNlRoZSBNaW5pc3RyeSBvZiBEaWdpdGFsIERldmVsb3BtZW50IGFu
ZCBDb21tdW5pY2F0aW9uczEgMB4GA1UEAwwXUnVzc2lhbiBUcnVzdGVkIFJvb3Qg
Q0EwHhcNMjIwMzAxMjEwNDE1WhcNMzIwMjI3MjEwNDE1WjBwMQswCQYDVQQGEwJS
VTE/MD0GA1UECgw2VGhlIE1pbmlzdHJ5IG9mIERpZ2l0YWwgRGV2ZWxvcG1lbnQg
YW5kIENvbW11bmljYXRpb25zMSAwHgYDVQQDDBdSdXNzaWFuIFRydXN0ZWQgUm9v
dCBDQTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBAMfFOZ8pUAL3+r2n
qqE0Zp52selXsKGFYoG0GM5bwz1bSFtCt+AZQMhkWQheI3poZAToYJu69pHLKS6Q
XBiwBC1cvzYmUYKMYZC7jE5YhEU2bSL0mX7NaMxMDmH2/NwuOVRj8OImVa5s1F4U
zn4Kv3PFlDBjjSjXKVY9kmjUBsXQrIHeaqmUIsPIlNWUnimXS0I0abExqkbdrXbX
YwCOXhOO2pDUx3ckmJlCMUGacUTnylyQW2VsJIyIGA8V0xzdaeUXg0VZ6ZmNUr5Y
Ber/EAOLPb8NYpsAhJe2mXjMB/J9HNsoFMBFJ0lLOT/+dQvjbdRZoOT8eqJpWnVD
U+QL/qEZnz57N88OWM3rabJkRNdU/Z7x5SFIM9FrqtN8xewsiBWBI0K6XFuOBOTD
4V08o4TzJ8+Ccq5XlCUW2L48pZNCYuBDfBh7FxkB7qDgGDiaftEkZZfApRg2E+M9
G8wkNKTPLDc4wH0FDTijhgxR3Y4PiS1HL2Zhw7bD3CbslmEGgfnnZojNkJtcLeBH
BLa52/dSwNU4WWLubaYSiAmA9IUMX1/RpfpxOxd4Ykmhz97oFbUaDJFipIggx5sX
ePAlkTdWnv+RWBxlJwMQ25oEHmRguNYf4Zr/Rxr9cS93Y+mdXIZaBEE0KS2iLRqa
OiWBki9IMQU4phqPOBAaG7A+eP8PAgMBAAGjZjBkMB0GA1UdDgQWBBTh0YHlzlpf
BKrS6badZrHF+qwshzAfBgNVHSMEGDAWgBTh0YHlzlpfBKrS6badZrHF+qwshzAS
BgNVHRMBAf8ECDAGAQH/AgEEMA4GA1UdDwEB/wQEAwIBhjANBgkqhkiG9w0BAQsF
AAOCAgEAALIY1wkilt/urfEVM5vKzr6utOeDWCUczmWX/RX4ljpRdgF+5fAIS4vH
tmXkqpSCOVeWUrJV9QvZn6L227ZwuE15cWi8DCDal3Ue90WgAJJZMfTshN4OI8cq
W9E4EG9wglbEtMnObHlms8F3CHmrw3k6KmUkWGoa+/ENmcVl68u/cMRl1JbW2bM+
/3A+SAg2c6iPDlehczKx2oa95QW0SkPPWGuNA/CE8CpyANIhu9XFrj3RQ3EqeRcS
AQQod1RNuHpfETLU/A2gMmvn/w/sx7TB3W5BPs6rprOA37tutPq9u6FTZOcG1Oqj
C/B7yTqgI7rbyvox7DEXoX7rIiEqyNNUguTk/u3SZ4VXE2kmxdmSh3TQvybfbnXV
4JbCZVaqiZraqc7oZMnRoWrXRG3ztbnbes/9qhRGI7PqXqeKJBztxRTEVj8ONs1d
WN5szTwaPIvhkhO3CO5ErU2rVdUr89wKpNXbBODFKRtgxUT70YpmJ46VVaqdAhOZ
D9EUUn4YaeLaS8AjSF/h7UkjOibNc4qVDiPP+rkehFWM66PVnP1Msh93tc+taIfC
EYVMxjh8zNbFuoc7fzvvrFILLe7ifvEIUqSVIC/AzplM/Jxw7buXFeGP1qVCBEHq
391d/9RAfaZ12zkwFsl+IKwE/OZxW8AHa9i1p4GO0YSNuczzEm4=
-----END CERTIFICATE-----`.trim()

/** Node's bundled roots plus the Russian root, handed to each T-Bank request only. */
export const TBANK_CA_BUNDLE: readonly string[] = [...rootCertificates, RUSSIAN_TRUSTED_ROOT_CA_PEM]

export type TBankTlsOptions = {
  /** Every request must go to this origin (e.g. https://business.tbank.ru). */
  origin?: string
  timeoutMs?: number
  maxResponseBytes?: number
}

/**
 * HTTPS transport for T-Bank with the Russian Trusted Root CA scoped to these requests, so the
 * clients work without a process-wide NODE_EXTRA_CA_CERTS. Redirects are not followed.
 */
export function createTBankTlsTransport(options: TBankTlsOptions = {}): TBankHttpsTransport {
  const timeoutMs = options.timeoutMs ?? 15_000
  const maxResponseBytes = options.maxResponseBytes ?? 1024 * 1024
  const pinned = options.origin ? new URL(options.origin).origin : null
  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const target = new URL(url)
      if (target.protocol !== 'https:') {
        reject(new Error('T-Bank transport requires HTTPS'))
        return
      }
      if (pinned && target.origin !== pinned) {
        reject(new Error('T-Bank transport refuses a non-pinned origin'))
        return
      }
      const body = typeof init.body === 'string' ? init.body : ''
      const headers: Record<string, string> = {}
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value
      })
      if (body) headers['content-length'] = String(Buffer.byteLength(body, 'utf8'))
      const req = request(
        target,
        { method: init.method ?? 'POST', headers, ca: [...TBANK_CA_BUNDLE], timeout: timeoutMs },
        (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > maxResponseBytes) {
              req.destroy(new Error('T-Bank response is too large'))
              return
            }
            chunks.push(chunk)
          })
          res.on('end', () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode ?? 502,
                headers: { 'content-type': String(res.headers['content-type'] ?? '') },
              }),
            ),
          )
          res.on('error', reject)
        },
      )
      req.on('timeout', () => req.destroy(new Error('T-Bank request timed out')))
      req.on('error', reject)
      req.end(body || undefined)
    })
}
