// bankid-stub.test.ts — the fake BankID used in development and e2e. It
// must behave like the real test server (ADR 35), so every rule here is one
// the live server showed on 2026-12-07 (see bankid-live.test.ts) or one
// BankID's documentation states. The clock is injected, so the 30-second
// order lifetime is tested without waiting.

import { describe, test, expect } from 'bun:test'
import {
  BankIdError,
  createStubBankIdClient,
  createStubBankIdTransport,
  STUB_BANKID_IDENTITY,
  type BankIdClient
} from '../../src/lib/bankid.ts'
import { parsePersonnummer } from '../../src/lib/personnummer.ts'

const START = Date.UTC(2026, 11, 7, 12, 0, 0)

function clock() {
  let now = START
  return { now: () => now, advance: (ms: number) => (now += ms) }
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

/** What the live server answered for a gone order: 400 invalidParameters. */
async function expectNoSuchOrder(promise: Promise<unknown>) {
  expect(await errorFrom(promise)).toMatchObject({ kind: 'api', errorCode: 'invalidParameters', httpStatus: 400 })
}

describe('a login, start to finish', () => {
  test('🔑 pending → pending → complete, then the order is gone', async () => {
    const time = clock()
    const client: BankIdClient = createStubBankIdClient({ now: time.now })
    const order = await client.auth({ endUserIp: '192.0.2.10' })
    expect(order.startedAtMs).toBe(START)

    expect(await client.collect(order.orderRef)).toMatchObject({ status: 'pending', hintCode: 'outstandingTransaction' })
    time.advance(2_000)
    expect(await client.collect(order.orderRef)).toMatchObject({ status: 'pending', hintCode: 'userSign' })
    time.advance(2_000)
    const done = await client.collect(order.orderRef)
    expect(done).toEqual({
      orderRef: order.orderRef,
      status: 'complete',
      completionData: {
        user: STUB_BANKID_IDENTITY,
        device: { ipAddress: '192.0.2.10' }, // the endUserIp — what a session-fixation check compares
        bankIdIssueDate: '2026-12-07Z',
        signature: Buffer.from('<stub-signature/>').toString('base64'),
        ocspResponse: Buffer.from('stub-ocsp').toString('base64')
      }
    })

    // BankID: "An order can't be collected twice."
    await expectNoSuchOrder(client.collect(order.orderRef))
  })

  test('the stub identity is Skatteverket test number 198501012382 — never a real person', () => {
    const parsed = parsePersonnummer(STUB_BANKID_IDENTITY.personalNumber, { referenceDate: new Date(START) })
    expect(parsed).toMatchObject({ ok: true, value: { kind: 'personnummer', normalized: '198501012382' } })
  })

  test('completeAfterCollects: 1 completes on the first collect', async () => {
    const client = createStubBankIdClient({ completeAfterCollects: 1 })
    const order = await client.auth({ endUserIp: '192.0.2.10' })
    expect((await client.collect(order.orderRef)).status).toBe('complete')
  })

  test('another user can be configured for e2e', async () => {
    const user = { personalNumber: '200002292399', name: 'Leap Year', givenName: 'Leap', surname: 'Year' }
    const client = createStubBankIdClient({ completeAfterCollects: 1, outcome: { status: 'complete', user } })
    const order = await client.auth({ endUserIp: '192.0.2.10' })
    expect(await client.collect(order.orderRef)).toMatchObject({ completionData: { user } })
  })

  test('a failed outcome (the user pressed Cancel in the app), then the order is gone', async () => {
    const client = createStubBankIdClient({ completeAfterCollects: 2, outcome: { status: 'failed', hintCode: 'userCancel' } })
    const order = await client.auth({ endUserIp: '192.0.2.10' })
    expect((await client.collect(order.orderRef)).status).toBe('pending')
    expect(await client.collect(order.orderRef)).toMatchObject({ status: 'failed', hintCode: 'userCancel' })
    await expectNoSuchOrder(client.collect(order.orderRef))
  })

  test('each order is separate', async () => {
    const client = createStubBankIdClient({ completeAfterCollects: 1 })
    const first = await client.auth({ endUserIp: '192.0.2.10' })
    const second = await client.auth({ endUserIp: '192.0.2.11' })
    expect(first.orderRef).not.toBe(second.orderRef)
    expect(first.qrStartSecret).not.toBe(second.qrStartSecret)
    expect(await client.collect(second.orderRef)).toMatchObject({ completionData: { device: { ipAddress: '192.0.2.11' } } })
    expect((await client.collect(first.orderRef)).status).toBe('complete')
  })
})

describe('cancel — as the live server does it', () => {
  test('🔑 after /cancel, collect is "No such order" — NOT failed/cancelled (measured, not documented)', async () => {
    const client = createStubBankIdClient()
    const order = await client.auth({ endUserIp: '192.0.2.10' })
    await client.cancel(order.orderRef)
    await expectNoSuchOrder(client.collect(order.orderRef))
  })

  test('a second /cancel is "No such order" too', async () => {
    const client = createStubBankIdClient()
    const order = await client.auth({ endUserIp: '192.0.2.10' })
    await client.cancel(order.orderRef)
    await expectNoSuchOrder(client.cancel(order.orderRef))
  })
})

describe('the 30-second lifetime', () => {
  test('🔑 an order nobody picks up fails with startFailed after 30 s, then is gone', async () => {
    const time = clock()
    const client = createStubBankIdClient({ now: time.now })
    const order = await client.auth({ endUserIp: '192.0.2.10' })
    time.advance(30_000)
    expect((await client.collect(order.orderRef)).status).toBe('pending') // exactly 30 s: still open
    time.advance(1)
    expect(await client.collect(order.orderRef)).toMatchObject({ status: 'failed', hintCode: 'startFailed' })
    await expectNoSuchOrder(client.collect(order.orderRef))
  })

  test('🔑 the 30 s limit is for STARTING: once the order has reported userSign, time does not fail it', async () => {
    // 20 collects, 2 s apart (BankID's rhythm): the last one is at 38 s.
    const time = clock()
    const client = createStubBankIdClient({ now: time.now, completeAfterCollects: 20 })
    const order = await client.auth({ endUserIp: '192.0.2.10' })
    const hints: Array<string | null> = []
    for (let collect = 1; collect < 20; collect += 1) {
      const result = await client.collect(order.orderRef)
      hints.push(result.status === 'pending' ? result.hintCode : `${result.status}!`)
      time.advance(2_000)
    }
    expect(hints).toEqual(['outstandingTransaction', ...Array.from({ length: 18 }, () => 'userSign')])
    expect(time.now() - START).toBe(38_000)
    expect((await client.collect(order.orderRef)).status).toBe('complete')
  })

  test('an order that only ever reported outstandingTransaction still fails after 30 s', async () => {
    const time = clock()
    const client = createStubBankIdClient({ now: time.now, completeAfterCollects: 20 })
    const order = await client.auth({ endUserIp: '192.0.2.10' })
    expect(await client.collect(order.orderRef)).toMatchObject({ status: 'pending', hintCode: 'outstandingTransaction' })
    time.advance(30_001)
    expect(await client.collect(order.orderRef)).toMatchObject({ status: 'failed', hintCode: 'startFailed' })
  })

  test('orderTtlMs can be shortened for tests', async () => {
    const time = clock()
    const client = createStubBankIdClient({ now: time.now, orderTtlMs: 5_000 })
    const order = await client.auth({ endUserIp: '192.0.2.10' })
    time.advance(5_001)
    expect(await client.collect(order.orderRef)).toMatchObject({ status: 'failed', hintCode: 'startFailed' })
  })
})

describe('things e2e must be able to make different from the default', () => {
  test('🔑 the device IP can differ from endUserIp — as it does in every real QR login', async () => {
    // Default: the endUserIp (true only for the same-device flow). A QR e2e
    // test that keeps the default would let a wrong IP check pass.
    const fixed = createStubBankIdClient({ completeAfterCollects: 1, deviceIpAddress: '198.51.100.7' })
    const order = await fixed.auth({ endUserIp: '192.0.2.10' })
    expect(await fixed.collect(order.orderRef)).toMatchObject({ completionData: { device: { ipAddress: '198.51.100.7' } } })

    const derived = createStubBankIdClient({ completeAfterCollects: 1, deviceIpAddress: (endUserIp) => `::ffff:${endUserIp}` })
    const second = await derived.auth({ endUserIp: '192.0.2.10' })
    expect(await derived.collect(second.orderRef)).toMatchObject({ completionData: { device: { ipAddress: '::ffff:192.0.2.10' } } })
  })

  test('risk is returned only when the order asked for it (returnRisk), like the real server', async () => {
    const client = createStubBankIdClient({ completeAfterCollects: 1, outcome: { status: 'complete', risk: 'high' } })
    const asked = await client.auth({ endUserIp: '192.0.2.10', returnRisk: true })
    expect(await client.collect(asked.orderRef)).toMatchObject({ completionData: { risk: 'high' } })
    const notAsked = await client.auth({ endUserIp: '192.0.2.10' })
    const result = await client.collect(notAsked.orderRef)
    expect(result.status === 'complete' && result.completionData.risk).toBeUndefined()
  })
})

describe('memory: abandoned orders are forgotten', () => {
  test('🔑 an order untouched for 30 s + 3 min 10 s is gone (BankID keeps timed-out orders that long)', async () => {
    const time = clock()
    const client = createStubBankIdClient({ now: time.now })
    const abandoned = await client.auth({ endUserIp: '192.0.2.10' })
    time.advance(30_000 + 190_000)
    await client.auth({ endUserIp: '192.0.2.10' }) // still within the window: kept
    expect(await client.collect(abandoned.orderRef)).toMatchObject({ status: 'failed', hintCode: 'startFailed' })

    const another = await client.auth({ endUserIp: '192.0.2.10' })
    time.advance(30_000 + 190_001)
    await client.auth({ endUserIp: '192.0.2.10' }) // eviction runs on /auth
    await expectNoSuchOrder(client.collect(another.orderRef))
  })

  test('at most 10 000 open orders: the oldest is dropped first', async () => {
    const client = createStubBankIdClient()
    const first = await client.auth({ endUserIp: '192.0.2.10' })
    for (let i = 0; i < 10_000; i += 1) await client.auth({ endUserIp: '192.0.2.10' })
    await expectNoSuchOrder(client.collect(first.orderRef))
  })
})

describe('the stub transport speaks HTTP like the real one', () => {
  test('/auth without endUserIp → 400 invalidParameters "Missing endUserIp" (as measured)', async () => {
    const response = await createStubBankIdTransport()('/auth', {})
    expect(response).toEqual({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ errorCode: 'invalidParameters', details: 'Missing endUserIp' })
    })
  })

  test('an unknown orderRef → 400 invalidParameters "No such order"', async () => {
    const response = await createStubBankIdTransport()('/collect', { orderRef: 'f00dbabe-0000-0000-0000-000000000000' })
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body)).toEqual({ errorCode: 'invalidParameters', details: 'No such order' })
  })

  test('refuses a nonsensical completeAfterCollects', () => {
    expect(() => createStubBankIdTransport({ completeAfterCollects: 0 })).toThrow('≥ 1')
  })
})
