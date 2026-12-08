// bankid.test.ts — the BankID client against a fake transport: BankID's own
// QR vectors, the requests we send, every collect status, error mapping,
// all 22 Swedish messages, mTLS configuration checks, the exact fetch call
// (with globalThis.fetch stubbed), the runtime guard, and the pinned roots.
// No network: the live server is in bankid-live.test.ts.

import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { createHash, createHmac, createPrivateKey, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  assertSafeBunVersion,
  autoStartUrl,
  bankIdUserMessage,
  BankIdError,
  createBankIdClient,
  createFetchTransport,
  qrCodeData,
  qrSecondsSince,
  transportError,
  type BankIdEnvironment,
  type BankIdFlow,
  type BankIdHttpResponse,
  type BankIdPath,
  type BankIdTransport
} from '../../src/lib/bankid.ts'
import { BANKID_TLS_ROOT_CA } from '../../src/lib/bankidCertificates.ts'
import { AppError } from '../../src/lib/errors.ts'

const TEST_CERT_PEM = readFileSync(new URL('../fixtures/bankid/FPTestcert5_20240610.pem', import.meta.url), 'utf8')

/** A transport that records every request and answers from a script. */
function fakeTransport(answer: (path: BankIdPath, body: Record<string, unknown>) => BankIdHttpResponse) {
  const requests: Array<{ path: BankIdPath; body: Record<string, unknown> }> = []
  const transport: BankIdTransport = async (path, body) => {
    requests.push({ path, body })
    return answer(path, body)
  }
  return { transport, requests }
}

const json = (status: number, body: unknown): BankIdHttpResponse => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body)
})

const APP_ORIGIN = 'https://fakturly-app.vercel.app'

const ORDER = {
  orderRef: '131daac9-16c6-4618-beb0-365768f37288',
  autoStartToken: '7c40b5c9-fa74-49cf-b98c-bfe651f9a7c6',
  qrStartToken: '67df3917-fa0d-44e5-b327-edcc928297f8',
  qrStartSecret: 'd28db9a7-4cde-429e-a983-359be676944c'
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

// ─── QR and app launch ────────────────────────────────────────────────────

describe('qrCodeData — BankID’s worked example (how-to-guides/qr-code)', () => {
  const { qrStartToken, qrStartSecret } = ORDER

  test.each([
    [0, 'dc69358e712458a66a7525beef148ae8526b1c71610eff2c16cdffb4cdac9bf8'],
    [1, '949d559bf23403952a94d103e67743126381eda00f0b3cbddbf7c96b1adcbce2'],
    [2, 'a9e5ec59cb4eee4ef4117150abc58fad7a85439a6a96ccbecc3668b41795b3f3']
  ])('%p seconds', (seconds, qrAuthCode) => {
    expect(qrCodeData(qrStartToken, qrStartSecret, seconds)).toBe(`bankid.${qrStartToken}.${seconds}.${qrAuthCode}`)
  })

  test('🔑 the key is the secret’s TEXT — hex-decoding the UUID gives a code no phone accepts', () => {
    // The tempting mistake: the secret looks like hex, so decode it to 16 bytes.
    const hexDecodedKey = Buffer.from(qrStartSecret.replace(/-/g, ''), 'hex')
    const wrong = createHmac('sha256', hexDecodedKey).update('0').digest('hex')
    expect(wrong).not.toBe('dc69358e712458a66a7525beef148ae8526b1c71610eff2c16cdffb4cdac9bf8')
    // What BankID publishes comes only from the text bytes.
    expect(createHmac('sha256', qrStartSecret).update('0').digest('hex')).toBe(
      'dc69358e712458a66a7525beef148ae8526b1c71610eff2c16cdffb4cdac9bf8'
    )
  })

  test.each([-1, 1.5, Number.NaN])('refuses %p seconds', (seconds) => {
    expect(() => qrCodeData(qrStartToken, qrStartSecret, seconds)).toThrow('non-negative integer')
  })

  test('qrSecondsSince counts whole seconds and never goes negative', () => {
    expect(qrSecondsSince(1_000, 1_000)).toBe(0)
    expect(qrSecondsSince(1_000, 2_999)).toBe(1)
    expect(qrSecondsSince(1_000, 500)).toBe(0) // a clock step backwards
  })
})

describe('autoStartUrl (how-to-guides/autostart)', () => {
  test('a universal link for phones, bankid:/// for the desktop program', () => {
    expect(autoStartUrl(ORDER.autoStartToken)).toBe(`https://app.bankid.com/?autostarttoken=${ORDER.autoStartToken}`)
    expect(autoStartUrl(ORDER.autoStartToken, 'desktop')).toBe(`bankid:///?autostarttoken=${ORDER.autoStartToken}`)
  })

  test('the token is URL-encoded and no deprecated redirect is added', () => {
    expect(autoStartUrl('a&b c')).toBe('https://app.bankid.com/?autostarttoken=a%26b%20c')
    expect(autoStartUrl(ORDER.autoStartToken)).not.toContain('redirect')
  })
})

// ─── Requests ─────────────────────────────────────────────────────────────

describe('auth — the request we send', () => {
  test('sends endUserIp, base64s userVisibleData, and stamps the start time from the injected clock', async () => {
    const { transport, requests } = fakeTransport(() => json(200, ORDER))
    const client = createBankIdClient({ transport, now: () => 1_700_000_000_000, allowedReturnOrigins: [APP_ORIGIN] })
    const order = await client.auth({
      endUserIp: '192.0.2.10',
      userVisibleData: 'Logga in på Fakturly',
      returnRisk: true,
      returnUrl: 'https://fakturly-app.vercel.app/login#nonce=abc'
    })
    expect(requests).toEqual([
      {
        path: '/auth',
        body: {
          endUserIp: '192.0.2.10',
          userVisibleData: Buffer.from('Logga in på Fakturly', 'utf8').toString('base64'),
          returnRisk: true,
          returnUrl: 'https://fakturly-app.vercel.app/login#nonce=abc'
        }
      }
    ])
    expect(order).toEqual({ ...ORDER, startedAtMs: 1_700_000_000_000 })
  })

  test('only endUserIp when nothing else is asked for; IPv6 is fine', async () => {
    const { transport, requests } = fakeTransport(() => json(200, ORDER))
    await createBankIdClient({ transport }).auth({ endUserIp: '2001:db8::1' })
    expect(requests[0]?.body).toEqual({ endUserIp: '2001:db8::1' })
  })

  test.each([
    [{ endUserIp: 'localhost' }, 'endUserIp'],
    [{ endUserIp: '10.0.0.1, 192.0.2.10' }, 'endUserIp'], // a raw X-Forwarded-For header
    [{ endUserIp: '192.0.2.10', returnUrl: 'http://fakturly.se/login' }, 'returnUrl'],
    [{ endUserIp: '192.0.2.10', returnUrl: 'not a url' }, 'returnUrl'],
    [{ endUserIp: '192.0.2.10', userVisibleData: 'x'.repeat(1200) }, 'userVisibleData']
  ])('%p is refused before any request leaves', async (request, field) => {
    const { transport, requests } = fakeTransport(() => json(200, ORDER))
    await expect(createBankIdClient({ transport, allowedReturnOrigins: [APP_ORIGIN] }).auth(request)).rejects.toThrow(field)
    expect(requests).toHaveLength(0)
  })
})

describe('returnUrl — BankID’s app opens it with the user’s login, so it is locked down', () => {
  const authWith = (returnUrl: string, allowedReturnOrigins?: string[]) => {
    const { transport, requests } = fakeTransport(() => json(200, ORDER))
    const promise = createBankIdClient({ transport, allowedReturnOrigins }).auth({ endUserIp: '192.0.2.10', returnUrl })
    return { promise, requests }
  }

  test('🔑 no allowlist configured → refused (fail closed)', async () => {
    await expect(authWith(`${APP_ORIGIN}/login`).promise).rejects.toThrow('allowedReturnOrigins')
  })

  test.each([
    ['another origin', 'https://evil.example/login'],
    ['"https:" without slashes — parses to another host', 'https:evil.example'],
    ['🔑 a tab: WHATWG drops it, and the host becomes fakturly-app.vercel.app.evil.example', `${APP_ORIGIN}\t.evil.example/`],
    ['a newline inside the path', `${APP_ORIGIN}/\nlogin`],
    ['a leading space', ` ${APP_ORIGIN}/login`],
    ['🔑 the allowed origin + ".evil.example" — a startsWith check would let it through', `${APP_ORIGIN}.evil.example/login`],
    ['🔑 user:password@ the allowed host — URL.origin ignores it', 'https://user:secret@fakturly-app.vercel.app/login'],
    ['a username alone', 'https://someone@fakturly-app.vercel.app/login'],
    ['the allowed host as a USERNAME — the real host is evil.example', `${APP_ORIGIN}@evil.example/login`]
  ])('%s → refused', async (_name, returnUrl) => {
    const { promise, requests } = authWith(returnUrl, [APP_ORIGIN])
    await expect(promise).rejects.toThrow('returnUrl')
    expect(requests).toHaveLength(0)
  })

  test('🔑 at most 512 characters: 512 is sent, 513 is refused', async () => {
    const base = `${APP_ORIGIN}/login#nonce=`
    const exactly = (length: number) => base + 'n'.repeat(length - base.length)

    const ok = authWith(exactly(512), [APP_ORIGIN])
    await ok.promise
    expect(ok.requests[0]?.body.returnUrl).toBe(exactly(512))

    const tooLong = authWith(exactly(513), [APP_ORIGIN])
    await expect(tooLong.promise).rejects.toThrow('at most 512')
    expect(tooLong.requests).toHaveLength(0)
  })

  test('what is SENT is the canonical form that was checked', async () => {
    const { promise, requests } = authWith(APP_ORIGIN, [APP_ORIGIN])
    await promise
    expect(requests[0]?.body.returnUrl).toBe(`${APP_ORIGIN}/`)
  })

  test.each([['http://fakturly.se'], ['https://fakturly.se/login'], ['fakturly.se']])(
    'allowedReturnOrigins %p is a configuration error at construction',
    (origin) => {
      expect(() => createBankIdClient({ transport: fakeTransport(() => json(200, ORDER)).transport, allowedReturnOrigins: [origin] })).toThrow(
        'allowedReturnOrigins'
      )
    }
  )
})

// ─── Answers ──────────────────────────────────────────────────────────────

describe('collect — every status', () => {
  const collectWith = (body: unknown) =>
    createBankIdClient({ transport: fakeTransport(() => json(200, body)).transport }).collect(ORDER.orderRef)

  test('pending with a known hint', async () => {
    expect(await collectWith({ orderRef: ORDER.orderRef, status: 'pending', hintCode: 'outstandingTransaction' })).toEqual({
      orderRef: ORDER.orderRef,
      status: 'pending',
      hintCode: 'outstandingTransaction'
    })
  })

  test('🔑 an unknown hintCode is tolerated — BankID adds them "without prior notice"', async () => {
    const result = await collectWith({ orderRef: ORDER.orderRef, status: 'pending', hintCode: 'somethingNew2027' })
    expect(result).toMatchObject({ status: 'pending', hintCode: 'somethingNew2027' })
  })

  test('a missing hintCode becomes null', async () => {
    expect(await collectWith({ orderRef: ORDER.orderRef, status: 'failed' })).toMatchObject({ status: 'failed', hintCode: null })
  })

  test('complete — the user, the device, the evidence; unknown new fields are dropped, not fatal', async () => {
    const result = await collectWith({
      orderRef: ORDER.orderRef,
      status: 'complete',
      completionData: {
        user: { personalNumber: '198501012382', name: 'Testa Testsson', givenName: 'Testa', surname: 'Testsson' },
        device: { ipAddress: '192.0.2.10', uhi: 'OZvYM9VvyiAmG7NA5jU5zRGcSsj4gk7JEE9U9cl9cbAS' },
        bankIdIssueDate: '2023-04-01Z',
        stepUp: { mrtd: true },
        signature: 'PD94bWw=',
        ocspResponse: 'MIIHdgoBAKCC',
        risk: 'low',
        somethingNew2027: { added: true }
      }
    })
    expect(result).toEqual({
      orderRef: ORDER.orderRef,
      status: 'complete',
      completionData: {
        user: { personalNumber: '198501012382', name: 'Testa Testsson', givenName: 'Testa', surname: 'Testsson' },
        device: { ipAddress: '192.0.2.10', uhi: 'OZvYM9VvyiAmG7NA5jU5zRGcSsj4gk7JEE9U9cl9cbAS' },
        bankIdIssueDate: '2023-04-01Z',
        stepUp: { mrtd: true },
        signature: 'PD94bWw=',
        ocspResponse: 'MIIHdgoBAKCC',
        risk: 'low'
      }
    })
  })

  test('🔑 an answer about ANOTHER order is refused — it would log one person in as another', async () => {
    const error = await errorFrom(
      collectWith({
        orderRef: 'someone-elses-order',
        status: 'complete',
        completionData: {
          user: { personalNumber: '198501012382', name: 'Testa Testsson', givenName: 'Testa', surname: 'Testsson' },
          device: { ipAddress: '192.0.2.10' },
          bankIdIssueDate: '2023-04-01Z',
          signature: 'x',
          ocspResponse: 'x'
        }
      })
    )
    expect(error).toMatchObject({ kind: 'protocol', message: expect.stringContaining('another order') })
  })

  test('an empty orderRef in the answer is refused', async () => {
    expect((await errorFrom(collectWith({ orderRef: '', status: 'pending', hintCode: 'started' }))).kind).toBe('protocol')
  })

  test('collect and cancel send only the orderRef', async () => {
    const { transport, requests } = fakeTransport((path) =>
      json(200, path === '/cancel' ? {} : { orderRef: ORDER.orderRef, status: 'pending', hintCode: 'started' })
    )
    const client = createBankIdClient({ transport })
    await client.collect(ORDER.orderRef)
    await client.cancel(ORDER.orderRef)
    expect(requests).toEqual([
      { path: '/collect', body: { orderRef: ORDER.orderRef } },
      { path: '/cancel', body: { orderRef: ORDER.orderRef } }
    ])
  })
})

describe('errors — mapped from what BankID actually sends', () => {
  const failWith = (response: BankIdHttpResponse) =>
    errorFrom(createBankIdClient({ transport: fakeTransport(() => response).transport }).collect(ORDER.orderRef))

  test.each([
    [400, 'alreadyInProgress', false],
    [400, 'invalidParameters', false],
    [401, 'unauthorized', false],
    [408, 'requestTimeout', false], // "Don't automatically retry"
    [500, 'internalError', false], // "Don't automatically retry"
    [503, 'maintenance', true], // the ONLY "Try again"
    [400, 'aBrandNewCode', false]
  ])('HTTP %p %p → api error, retryable %p', async (status, errorCode, retryable) => {
    const error = await failWith(json(status, { errorCode, details: 'whatever' }))
    expect(error).toMatchObject({ kind: 'api', errorCode, httpStatus: status, retryable })
  })

  test('415 without `details` (as the server sends it) is still an api error', async () => {
    expect(await failWith(json(415, { errorCode: 'unsupportedMediaType' }))).toMatchObject({
      kind: 'api',
      errorCode: 'unsupportedMediaType'
    })
  })

  test('🔑 nginx’s HTML 403 (no client certificate) is a protocol error — HTML is never parsed', async () => {
    const error = await failWith({ status: 403, contentType: 'text/html', body: '<html><body>403 Forbidden</body></html>' })
    expect(error).toMatchObject({ kind: 'protocol', errorCode: null, httpStatus: 403, retryable: false })
  })

  test('JSON-looking text without a JSON content type is not trusted', async () => {
    const error = await failWith({ status: 400, contentType: 'text/plain', body: '{"errorCode":"invalidParameters"}' })
    expect(error.kind).toBe('protocol')
  })

  test('a 503 HTML page is retryable; a 502 is not', async () => {
    expect((await failWith({ status: 503, contentType: 'text/html', body: '' })).retryable).toBe(true)
    expect((await failWith({ status: 502, contentType: 'text/html', body: '' })).retryable).toBe(false)
  })

  test('🔑 only 200 is success: a 201, 202, 204 or 299 with a perfect body is still refused', async () => {
    // BankID documents 200 as its only success. Any other status is an
    // answer we do not understand — an order body under it is not trusted.
    for (const status of [201, 202, 204, 299]) {
      const { transport } = fakeTransport(() => json(status, ORDER))
      const error = await errorFrom(createBankIdClient({ transport }).auth({ endUserIp: '192.0.2.10' }))
      expect(error).toMatchObject({ kind: 'protocol', httpStatus: status, retryable: false })
    }
    const { transport } = fakeTransport(() => json(204, {}))
    expect(await errorFrom(createBankIdClient({ transport }).cancel(ORDER.orderRef))).toMatchObject({ kind: 'protocol', httpStatus: 204 })
  })

  test('200 that is not JSON, or not the documented shape → protocol', async () => {
    expect((await failWith({ status: 200, contentType: 'text/html', body: '<html/>' })).kind).toBe('protocol')
    expect((await failWith(json(200, { status: 'pending' }))).message).toContain('orderRef')
    expect((await failWith(json(200, { orderRef: 'x', status: 'unheardOf' }))).kind).toBe('protocol')
  })

  test('🔑 no error message ever contains a personnummer', async () => {
    // A malformed completion (11 digits) and a `details` text that echoes one.
    const shapes = [
      json(200, {
        orderRef: ORDER.orderRef,
        status: 'complete',
        completionData: {
          user: { personalNumber: '19850101238', name: 'Testa Testsson', givenName: 'Testa', surname: 'Testsson' },
          device: { ipAddress: '192.0.2.10' },
          bankIdIssueDate: '2023-04-01Z',
          signature: 'x',
          ocspResponse: 'x'
        }
      }),
      json(400, { errorCode: 'invalidParameters', details: 'Incorrect personalNumber 198501012382' })
    ]
    for (const response of shapes) {
      const error = await failWith(response)
      const everything = `${error.message} ${error.stack} ${JSON.stringify(error)}`
      expect(everything).not.toContain('1985010123')
    }
    expect((await failWith(shapes[0] as BankIdHttpResponse)).message).toContain('completionData.user.personalNumber')
  })

  test('🔑 an errorCode that is not an identifier is not trusted (it would reach the message)', async () => {
    const error = await failWith(json(400, { errorCode: 'invalidParameters 198501012382' }))
    expect(error).toMatchObject({ kind: 'protocol', errorCode: null, httpStatus: 400 })
    expect(`${error.message} ${JSON.stringify(error)}`).not.toContain('1985010123')
  })

  test('BankIdError is not an AppError — none of these is the user’s fault', async () => {
    expect(await failWith(json(500, { errorCode: 'internalError' }))).not.toBeInstanceOf(AppError)
  })
})

// ─── Messages ─────────────────────────────────────────────────────────────

describe('bankIdUserMessage — BankID’s recommended Swedish messages', () => {
  const pending = (hintCode: string | null) => ({ orderRef: 'x', status: 'pending' as const, hintCode })
  const failed = (hintCode: string | null) => ({ orderRef: 'x', status: 'failed' as const, hintCode })

  type Source = Parameters<typeof bankIdUserMessage>[0]
  const apiError = (errorCode: string) => new BankIdError('api', 'x', { errorCode })

  // Every one of BankID's 22 texts, word for word as on
  // developers.bankid.com/ui-resources/user-messages (except RFA15 (B)'s typo
  // "gitligt", corrected), reached through the code that shows it. One
  // changed letter anywhere in the module fails here.
  const TEXTS: Array<[string, Source, BankIdFlow, string, string]> = [
    ['pending outstandingTransaction, QR', pending('outstandingTransaction'), 'qr', 'RFA1', 'Starta BankID-appen.'],
    ['pending noClient', pending('noClient'), 'qr', 'RFA1', 'Starta BankID-appen.'],
    ['failed cancelled', failed('cancelled'), 'qr', 'RFA3', 'Åtgärden avbröts. Försök igen.'],
    ['error alreadyInProgress', apiError('alreadyInProgress'), 'qr', 'RFA4', 'En identifiering eller underskrift pågår redan för ditt personnummer. Försök igen.'],
    ['transport error', new BankIdError('transport', 'x'), 'qr', 'RFA5', 'Något gick fel. Försök igen.'],
    ['failed userCancel', failed('userCancel'), 'qr', 'RFA6', 'Åtgärden avbröts.'],
    [
      'failed expiredTransaction',
      failed('expiredTransaction'),
      'qr',
      'RFA8',
      'BankID-appen svarar inte. Kontrollera att den är startad och att du har internetanslutning. Försök sedan igen.'
    ],
    ['pending userSign', pending('userSign'), 'qr', 'RFA9', 'Skriv in din säkerhetskod i BankID-appen och välj Identifiera eller Skriv under.'],
    ['pending outstandingTransaction, same device', pending('outstandingTransaction'), 'sameDevice', 'RFA13', 'Försöker starta BankID-appen.'],
    ['pending started (B)', pending('started'), 'qr', 'RFA15', 'Söker efter BankID. Säkerställ att du har ett giltigt BankID på den här enheten.'],
    [
      'failed certificateErr',
      failed('certificateErr'),
      'qr',
      'RFA16',
      'Ditt BankID är för gammalt eller spärrat. Använd ett annat BankID eller skaffa ett nytt hos din bank.'
    ],
    [
      'failed startFailed, same device (A)',
      failed('startFailed'),
      'sameDevice',
      'RFA17',
      'Du verkar inte ha BankID-appen/programmet. Installera den och skaffa ett BankID hos din bank.'
    ],
    ['failed startFailed, QR (B)', failed('startFailed'), 'qr', 'RFA17', 'Misslyckades att läsa av QR-koden. Starta BankID-appen och läs av QR-koden.'],
    ['pending processing', pending('processing'), 'qr', 'RFA21', 'En identifiering eller underskrift pågår.'],
    ['pending, a code BankID adds later', pending('somethingNew2027'), 'qr', 'RFA21', 'En identifiering eller underskrift pågår.'],
    ['failed, a code BankID adds later', failed('somethingNew2027'), 'qr', 'RFA22', 'Något gick fel. Försök igen.'],
    ['pending userMrtd', pending('userMrtd'), 'qr', 'RFA23', 'Fotografera och läs av din ID-handling med BankID-appen.'],
    ['pending userFace', pending('userFace'), 'qr', 'RFA24', 'Gör en ansiktsigenkänning i BankID-appen.'],
    ['pending userStepUp', pending('userStepUp'), 'qr', 'RFA25', 'Välj hur du vill bekräfta din identitet i BankID-appen.'],
    ['failed mrtdVerificationFailed', failed('mrtdVerificationFailed'), 'qr', 'RFA26', 'Kontrollen av din ID-handling misslyckades. Försök igen.'],
    ['failed facialRecognitionFailed', failed('facialRecognitionFailed'), 'qr', 'RFA27', 'Ansiktsigenkänningen misslyckades. Försök igen.'],
    [
      'failed nfcNotSupportedByDevice',
      failed('nfcNotSupportedByDevice'),
      'qr',
      'RFA28',
      'Din enhet saknar den läsare som behövs för att kontrollera ID-handlingar.'
    ],
    [
      'failed multipleBankIdsOnDevice',
      failed('multipleBankIdsOnDevice'),
      'qr',
      'RFA29',
      'Du har flera BankID på din enhet. Du behöver radera alla utom ett BankID för att kunna slutföra identifieringen. Det gör du under Meny - Inställningar i din BankID-app.'
    ],
    ['failed stepUpFailed', failed('stepUpFailed'), 'qr', 'RFA30', 'Bekräftelsen av din identitet misslyckades. Försök igen.']
  ]

  test.each(TEXTS)('%s', (_name, source, flow, rfa, text) => {
    expect(bankIdUserMessage(source, flow)).toEqual({ rfa, text })
  })

  test('the table covers all 22 of BankID’s texts', () => {
    // RFA5 and RFA22 share a text; RFA17 (A) and (B) share an id.
    expect(new Set(TEXTS.map(([, , , rfa, text]) => `${rfa}: ${text}`)).size).toBe(22)
  })

  test.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])(
    '🔑 a hintCode named like an Object.prototype member (%p) falls through to the general message',
    (hintCode) => {
      expect(bankIdUserMessage(pending(hintCode), 'qr').rfa).toBe('RFA21')
      expect(bankIdUserMessage(failed(hintCode), 'qr').rfa).toBe('RFA22')
    }
  )

  test('notSupportedByUserApp has no RFA text — ours asks the user to update', () => {
    expect(bankIdUserMessage(failed('notSupportedByUserApp'), 'qr')).toEqual({
      rfa: null,
      text: 'Uppdatera BankID-appen till den senaste versionen och försök igen.'
    })
  })

  test.each([
    [new BankIdError('api', 'x', { errorCode: 'alreadyInProgress' }), 'RFA4'],
    [new BankIdError('api', 'x', { errorCode: 'maintenance' }), 'RFA5'],
    [new BankIdError('api', 'x', { errorCode: 'internalError' }), 'RFA5'],
    [new BankIdError('api', 'x', { errorCode: 'requestTimeout' }), 'RFA5'],
    [new BankIdError('api', 'x', { errorCode: 'invalidParameters' }), 'RFA22'], // our bug, not "a BankID error"
    [new BankIdError('api', 'x', { errorCode: 'aBrandNewCode' }), 'RFA22'],
    [new BankIdError('transport', 'x'), 'RFA5'],
    [new BankIdError('protocol', 'x'), 'RFA22']
  ])('error %p → %p', (error, code) => {
    expect(bankIdUserMessage(error, 'qr').rfa).toBe(code)
  })
})

// ─── mTLS configuration ───────────────────────────────────────────────────

describe('createFetchTransport — configuration fails at boot, not at the first login', () => {
  const NOW_2026 = () => Date.UTC(2026, 11, 7)
  const config = { environment: 'test' as const, certificatePem: TEST_CERT_PEM, privateKeyPem: TEST_CERT_PEM, now: NOW_2026 }

  test('BankID’s published test certificate, with its published passphrase, is accepted', () => {
    expect(typeof createFetchTransport({ ...config, passphrase: 'qwerty123' })).toBe('function')
  })

  test('🔑 a wrong passphrase fails now, with a clear message that does not echo it', () => {
    expect(() => createFetchTransport({ ...config, passphrase: 'qwerty124' })).toThrow('wrong passphrase')
    try {
      createFetchTransport({ ...config, passphrase: 'qwerty124' })
    } catch (error) {
      expect((error as Error).message).not.toContain('qwerty124')
    }
  })

  test('a key that is not the certificate’s is refused', () => {
    const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    expect(() => createFetchTransport({ ...config, privateKeyPem: otherKey })).toThrow('does not match its key')
  })

  test('an expired certificate is refused (it is valid until 2029-05-28)', () => {
    expect(() => createFetchTransport({ ...config, passphrase: 'qwerty123', now: () => Date.UTC(2029, 5, 1) })).toThrow('expired')
  })

  test('a certificate that is not valid yet is refused', () => {
    expect(() => createFetchTransport({ ...config, passphrase: 'qwerty123', now: () => Date.UTC(2024, 0, 1) })).toThrow(
      'not valid until'
    )
  })

  test.each(['constructor', '__proto__', 'toString', 'hasOwnProperty', 'staging', ''])(
    '🔑 environment %p is refused — an inherited key would mean no pinned CA at all',
    (environment) => {
      expect(() => createFetchTransport({ ...config, passphrase: 'qwerty123', environment: environment as BankIdEnvironment })).toThrow(
        'environment must be test or production'
      )
    }
  )

  test('🔑 the running Bun version is checked first — a leaking runtime gets no transport', () => {
    const running = process.versions.bun
    try {
      process.versions.bun = '1.3.14'
      expect(() => createFetchTransport({ ...config, passphrase: 'qwerty123' })).toThrow('needs Bun ≥ 1.4.3')
      delete process.versions.bun // not Bun at all: Node's fetch would ignore `tls`
      expect(() => createFetchTransport({ ...config, passphrase: 'qwerty123' })).toThrow('version is unknown')
    } finally {
      process.versions.bun = running
    }
  })
})

describe('assertSafeBunVersion — oven-sh/bun#43684, fixed in 1.4.3', () => {
  test.each(['1.3.14', '1.4.2', '1.3.7', '0.9.99', '1.4.3-canary.7'])('🔑 %p is refused', (version) => {
    expect(() => assertSafeBunVersion(version)).toThrow('needs Bun ≥ 1.4.3')
  })

  test.each(['1.4.3', '1.4.4', '1.5.0', '1.10.0', '2.0.0', '1.4.4-canary.1+3f2a9c1'])('%p is accepted', (version) => {
    expect(() => assertSafeBunVersion(version)).not.toThrow()
  })

  test.each([undefined, '', 'latest', '1.4', 'v1.4.3', '1.4.3 '])('an unreadable version (%p) is refused — fail closed', (version) => {
    expect(() => assertSafeBunVersion(version)).toThrow('version is unknown')
  })
})

describe('createFetchTransport — the exact fetch call (globalThis.fetch stubbed)', () => {
  const config = { certificatePem: TEST_CERT_PEM, privateKeyPem: TEST_CERT_PEM, passphrase: 'qwerty123', now: () => Date.UTC(2026, 11, 8) }
  // What fetch must get: ONE clean certificate (the fixture also holds the
  // encrypted key and "Bag Attributes" lines) and the key in the clear.
  const CLEAN_CERT = new X509Certificate(TEST_CERT_PEM).toString()
  const CLEAR_KEY = createPrivateKey({ key: TEST_CERT_PEM, format: 'pem', passphrase: 'qwerty123' })
    .export({ type: 'pkcs8', format: 'pem' })
    .toString()

  type SentInit = RequestInit & { tls?: Record<string, unknown> }
  let realFetch: typeof fetch
  beforeEach(() => {
    realFetch = globalThis.fetch
  })
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  function stubFetch(respond: (init: SentInit) => Promise<Response>) {
    const calls: Array<{ url: string; init: SentInit }> = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} })
      return respond(init ?? {})
    }) as typeof fetch
    return calls
  }
  const okJson = async () => new Response('{"orderRef":"x"}', { status: 200, headers: { 'content-type': 'application/json' } })

  test('🔑 test environment: URL, POST, exact headers, no redirects, a timeout, the pinned test root', async () => {
    const calls = stubFetch(okJson)
    const answer = await createFetchTransport({ ...config, environment: 'test' })('/auth', { endUserIp: '192.0.2.10' })

    expect(answer).toEqual({ status: 200, contentType: 'application/json', body: '{"orderRef":"x"}' })
    expect(calls).toHaveLength(1)
    const { url, init } = calls[0] as { url: string; init: SentInit }
    expect(url).toBe('https://appapi2.test.bankid.com/rp/v6.0/auth')
    expect(init.method).toBe('POST')
    // Exactly this header and no other — "; charset=utf-8" is a 415.
    expect(init.headers).toEqual({ 'content-type': 'application/json' })
    expect(init.body).toBe('{"endUserIp":"192.0.2.10"}')
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.signal?.aborted).toBe(false)
    expect(init.tls).toEqual({ cert: CLEAN_CERT, key: CLEAR_KEY, ca: BANKID_TLS_ROOT_CA.test.pem, rejectUnauthorized: true })
  })

  test('🔑 production environment: production URL, the pinned PRODUCTION root', async () => {
    const calls = stubFetch(okJson)
    await createFetchTransport({ ...config, environment: 'production' })('/collect', { orderRef: 'x' })
    expect(calls[0]?.url).toBe('https://appapi2.bankid.com/rp/v6.0/collect')
    expect(calls[0]?.init.tls?.ca).toBe(BANKID_TLS_ROOT_CA.production.pem)
    expect(calls[0]?.init.tls?.rejectUnauthorized).toBe(true)
  })

  test('the signal is a timeout: no answer within timeoutMs → a retryable TimeoutError on /collect', async () => {
    stubFetch(
      (init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        })
    )
    const started = performance.now()
    const error = await errorFrom(createFetchTransport({ ...config, environment: 'test', timeoutMs: 25 })('/collect', { orderRef: 'x' }))
    expect(performance.now() - started).toBeGreaterThanOrEqual(20)
    expect(error).toMatchObject({ kind: 'transport', retryable: true, message: 'BankID /collect: no answer (TimeoutError)' })
  })

  test('a refused certificate from fetch comes out as "TLS refused", never retryable', async () => {
    stubFetch(async () => {
      throw Object.assign(new TypeError('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })
    })
    const error = await errorFrom(createFetchTransport({ ...config, environment: 'test' })('/collect', { orderRef: 'x' }))
    expect(error).toMatchObject({ kind: 'transport', retryable: false, message: 'BankID /collect: TLS refused (UNABLE_TO_VERIFY_LEAF_SIGNATURE)' })
  })
})

describe('transportError — a refused certificate is not a network blip', () => {
  const withCode = (code: string, name = 'TypeError') => Object.assign(new Error('x'), { name, code })

  test.each([
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'CERT_HAS_EXPIRED',
    'SELF_SIGNED_CERT_IN_CHAIN'
  ])('🔑 %p on /collect → never retryable, and named in the message for alerting', (code) => {
    expect(transportError('/collect', withCode(code))).toMatchObject({
      kind: 'transport',
      retryable: false,
      message: `BankID /collect: TLS refused (${code})`
    })
  })

  test('a timeout on /collect is retryable (the next poll is due anyway); on /auth it is not', () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    expect(transportError('/collect', timeout)).toMatchObject({ retryable: true, message: 'BankID /collect: no answer (TimeoutError)' })
    expect(transportError('/auth', timeout).retryable).toBe(false)
  })

  test('a code that is not a plain identifier never reaches the message', () => {
    const odd = withCode('weird code 198501012382', 'Error')
    expect(transportError('/collect', odd).message).toBe('BankID /collect: no answer (Error)')
  })
})

describe('pinned certificates', () => {
  test('🔑 the test certificate fixture is byte-for-byte BankID’s (SHA-256)', () => {
    const bytes = readFileSync(new URL('../fixtures/bankid/FPTestcert5_20240610.pem', import.meta.url))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('7efe6b8216bfd4fbac31ce54fe20f8dd1bb7c6a95b912efe1d3d0f3960641a2d')
    expect(new X509Certificate(TEST_CERT_PEM).fingerprint256).toBe(
      'EF:15:B3:E1:83:7B:D4:AD:E7:E4:BF:A1:D0:A0:7E:9B:E9:36:E0:38:9C:10:80:60:77:D0:EB:51:27:1A:D5:F5'
    )
  })

  test.each(['test', 'production'] as const)('🔑 the %s TLS root’s PEM has the pinned fingerprint', (environment) => {
    const root = BANKID_TLS_ROOT_CA[environment]
    const certificate = new X509Certificate(root.pem)
    expect(certificate.fingerprint256).toBe(root.sha256)
    expect(certificate.subject.split('\n').join(', ')).toBe(root.subject)
    expect(certificate.issuer).toBe(certificate.subject) // a root: self-issued
    expect(certificate.ca).toBe(true)
    expect(Date.parse(certificate.validTo)).toBe(Date.parse(environment === 'test' ? 'Dec 31 12:39:31 2034 GMT' : 'Dec 31 12:34:07 2034 GMT'))
  })

  // BankID publishes the PEM text, not fingerprints. These SHA-256s were
  // computed from the published PEMs (2026-12-07). Spelled out here as well,
  // so replacing a root's PEM AND its pin together still fails a test — a
  // root change must show up in a review of this file.
  test('🔑 the pinned fingerprints are fixed here too, independently of bankidCertificates.ts', () => {
    expect(BANKID_TLS_ROOT_CA.production.sha256).toBe(
      'E6:A2:D4:5C:0A:10:51:C9:59:42:86:49:F8:6A:09:A9:B2:15:2C:D5:51:99:3C:C2:EB:4C:F0:94:BD:AC:BE:CB'
    )
    expect(BANKID_TLS_ROOT_CA.test.sha256).toBe(
      'F3:D0:74:0E:BF:B3:70:0E:3B:81:AA:79:1F:EE:45:14:72:69:8C:84:E1:99:C2:EB:48:A4:43:FF:1D:5B:40:5C'
    )
  })
})
