// bankid-live.test.ts — the real BankID TEST server, over mutual TLS with
// BankID's public test certificate. Calls the network: set
// SKIP_NETWORK_TESTS=1 to skip (CI does). A login cannot be COMPLETED here —
// that needs a person with a test BankID on a phone — so these tests pin
// what the server does around a login, and the stub (bankid-stub.test.ts)
// copies it. BANKID_SLOW_TESTS=1 adds the 30-second lifetime test.

import { describe, test, expect } from 'bun:test'
import { createPrivateKey, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  BANKID_BASE_URLS,
  BankIdError,
  createBankIdClient,
  createLiveBankIdClient,
  qrCodeData,
  type BankIdTransport
} from '../../src/lib/bankid.ts'
import { BANKID_TLS_ROOT_CA } from '../../src/lib/bankidCertificates.ts'

const describeNetwork = process.env.SKIP_NETWORK_TESTS ? describe.skip : describe
const testSlow = process.env.BANKID_SLOW_TESTS ? test : test.skip

const PEM = readFileSync(new URL('../fixtures/bankid/FPTestcert5_20240610.pem', import.meta.url), 'utf8')
const CERT = new X509Certificate(PEM).toString()
const KEY = createPrivateKey({ key: PEM, format: 'pem', passphrase: 'qwerty123' }).export({ type: 'pkcs8', format: 'pem' }).toString()
// A documentation address (RFC 5737): BankID only needs a well-formed IP here.
const END_USER_IP = '192.0.2.10'

const live = () => createLiveBankIdClient({ environment: 'test', certificatePem: PEM, privateKeyPem: PEM, passphrase: 'qwerty123' })

/**
 * TEST-ONLY SEAM. The library has no way to choose its CA — that is the
 * point: the pinned root cannot be switched by config. To show that the real
 * TLS stack enforces the pin, this swaps `tls.ca` on the request's way OUT of
 * the transport, then hands it to Bun's real fetch. It lives here, not in
 * src/, so production code cannot reach it; `finally` puts fetch back.
 */
async function withCaSwappedTo<T>(caPem: string, run: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch
  const swapping = (input: string | URL | Request, init?: RequestInit) => {
    const tls = (init as { tls?: Record<string, unknown> } | undefined)?.tls
    return realFetch(input, { ...init, tls: { ...tls, ca: caPem } } as RequestInit)
  }
  globalThis.fetch = swapping as typeof fetch
  try {
    return await run()
  } finally {
    globalThis.fetch = realFetch
  }
}

async function errorFrom(promise: Promise<unknown>): Promise<BankIdError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof BankIdError) return error
    throw error
  }
  throw new Error('Expected a BankIdError')
}

/** fetch to the test server with our TLS settings, but a request we choose. */
function rawPost(path: string, init: { contentType?: string; withClientCert?: boolean } = {}) {
  const headers: Record<string, string> = {}
  if (init.contentType) headers['content-type'] = init.contentType
  const tls = init.withClientCert === false ? { ca: BANKID_TLS_ROOT_CA.test.pem } : { cert: CERT, key: KEY, ca: BANKID_TLS_ROOT_CA.test.pem }
  return fetch(`${BANKID_BASE_URLS.test}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ endUserIp: END_USER_IP }),
    signal: AbortSignal.timeout(10_000),
    tls
  } as RequestInit)
}

describeNetwork('BankID test server (live, mutual TLS)', () => {
  test('🔑 mutual TLS works: /auth returns an order, and its QR code can be drawn', async () => {
    const client = live()
    const order = await client.auth({ endUserIp: END_USER_IP })
    expect(order.orderRef).toMatch(/^[0-9a-f-]{36}$/)
    expect(qrCodeData(order.qrStartToken, order.qrStartSecret, 0)).toMatch(/^bankid\.[0-9a-f-]{36}\.0\.[0-9a-f]{64}$/)
    await client.cancel(order.orderRef)
  })

  test('a fresh order is pending: outstandingTransaction', async () => {
    const client = live()
    const order = await client.auth({ endUserIp: END_USER_IP })
    expect(await client.collect(order.orderRef)).toEqual({ orderRef: order.orderRef, status: 'pending', hintCode: 'outstandingTransaction' })
    await client.cancel(order.orderRef)
  })

  test('🔑 after /cancel, collect is 400 invalidParameters — not failed/cancelled (the stub copies this)', async () => {
    const client = live()
    const order = await client.auth({ endUserIp: END_USER_IP })
    await client.cancel(order.orderRef)
    expect(await errorFrom(client.collect(order.orderRef))).toMatchObject({
      kind: 'api',
      errorCode: 'invalidParameters',
      httpStatus: 400,
      retryable: false
    })
    expect(await errorFrom(client.cancel(order.orderRef))).toMatchObject({ errorCode: 'invalidParameters' })
  })

  test('🔑 TRAP: "application/json; charset=utf-8" is refused with 415 — the client sends exactly application/json', async () => {
    const response = await rawPost('/auth', { contentType: 'application/json; charset=utf-8' })
    expect(response.status).toBe(415)
    expect(await response.json()).toEqual({ errorCode: 'unsupportedMediaType' })
  })

  test('🔑 TRAP: without a client certificate the answer is an HTML 403 — a protocol error, not JSON', async () => {
    const response = await rawPost('/auth', { contentType: 'application/json', withClientCert: false })
    expect(response.status).toBe(403)
    expect(response.headers.get('content-type') ?? '').not.toContain('json')

    // The same answer through the client: a protocol error, nothing parsed.
    const noCert: BankIdTransport = async (path) => {
      const raw = await rawPost(path, { contentType: 'application/json', withClientCert: false })
      return { status: raw.status, contentType: raw.headers.get('content-type'), body: await raw.text() }
    }
    expect(await errorFrom(createBankIdClient({ transport: noCert }).auth({ endUserIp: END_USER_IP }))).toMatchObject({
      kind: 'protocol',
      httpStatus: 403
    })
  })

  test('🔑 the wrong root CA is refused: the PRODUCTION root does not vouch for the test server', async () => {
    const error = await errorFrom(withCaSwappedTo(BANKID_TLS_ROOT_CA.production.pem, () => live().auth({ endUserIp: END_USER_IP })))
    // A refused certificate: never retryable, and named so monitoring can alert.
    expect(error).toMatchObject({ kind: 'transport', retryable: false, message: expect.stringContaining('TLS refused') })
  })

  testSlow(
    'an order nobody picks up fails with startFailed after ~30 s, then is gone (the stub copies this)',
    async () => {
      const client = live()
      const order = await client.auth({ endUserIp: END_USER_IP })
      const started = Date.now()
      let last = await client.collect(order.orderRef)
      while (last.status === 'pending' && Date.now() - started < 45_000) {
        await Bun.sleep(2_000) // BankID: collect every two seconds
        last = await client.collect(order.orderRef)
      }
      expect(last).toMatchObject({ status: 'failed', hintCode: 'startFailed' })
      expect(Date.now() - started).toBeGreaterThan(28_000)
      expect(await errorFrom(client.collect(order.orderRef))).toMatchObject({ errorCode: 'invalidParameters' })
    },
    60_000
  )
})
