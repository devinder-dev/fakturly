// organization-validator.test.ts — normalising and checking an organization's
// Swedish identifiers. No database: these are pure functions.

import { describe, test, expect } from 'bun:test'
import Fastify from 'fastify'
import errorHandler from '../../src/plugins/errorHandler.ts'
import {
  createOrganizationSchema,
  orgNumberSchema,
  bankgiroSchema,
  vatNumberSchema
} from '../../src/validators/organization.validator.ts'

const base = {
  name: 'Exempel AB',
  orgNumber: '556677-8899',
  address: 'Storgatan 1, 111 22 Stockholm',
  email: 'faktura@exempel.se'
}

describe('organisationsnummer', () => {
  test.each([
    ['5566778899', '556677-8899'],
    ['556677-8899', '556677-8899'],
    [' 556677 8899 ', '556677-8899']
  ])('%p is stored as %p', (input, stored) => {
    expect(orgNumberSchema.parse(input)).toBe(stored)
  })

  test.each(['556677-889', '55667788990', '55667A-8899', ''])('%p is rejected', (input) => {
    expect(orgNumberSchema.safeParse(input).success).toBe(false)
  })

  // The check is lib/personnummer.ts's (Luhn + third digit ≥ 2), shared
  // with every other Swedish identifier — not a format regex of our own.
  test('the demo company\'s number passes, however it is written', () => {
    for (const written of ['559123-4561', '5591234561', '559123 4561']) {
      expect(orgNumberSchema.parse(written)).toBe('559123-4561')
    }
  })

  test.each([
    ['559123-4562', 'a well-formed number with the wrong check digit'],
    ['559213-4561', 'two digits swapped'],
    ['640823-3234', 'a valid PERSONNUMMER — its third digit is a month, below 2']
  ])('%p is rejected: %s — one message, not a pile', (input) => {
    expect(orgNumberSchema.safeParse(input).error?.issues.map((issue) => issue.message)).toEqual([
      'Ogiltigt organisationsnummer'
    ])
  })

  test('🔑 a wrong check digit is a 400, through the real error handler', async () => {
    // No HTTP route creates or edits an organization yet (PATCH
    // /organization comes with the settings page). So: the app's own error
    // handler, and a route that parses the schema like every route does.
    const app = Fastify()
    await app.register(errorHandler)
    app.post('/organisation', async (request) => createOrganizationSchema.parse(request.body))

    const res = await app.inject({
      method: 'POST',
      url: '/organisation',
      payload: { ...base, orgNumber: '559123-4562' }
    })
    await app.close()

    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('VALIDATION_ERROR')
    expect(res.json().error.details).toEqual([{ field: 'orgNumber', message: 'Ogiltigt organisationsnummer' }])
  })
})

describe('momsregistreringsnummer', () => {
  test('is stored uppercase without spaces', () => {
    expect(vatNumberSchema.parse('se 5566778899 01')).toBe('SE556677889901')
  })

  test('must belong to the same organisationsnummer', () => {
    const result = createOrganizationSchema.safeParse({ ...base, vatNumber: 'SE112233445501' })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.path).toEqual(['vatNumber'])
  })

  test('a malformed one gets ONE message — the format, not a misleading mismatch', () => {
    const result = createOrganizationSchema.safeParse({ ...base, vatNumber: 'SE5566-77889901' })
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'Ogiltigt momsregistreringsnummer'
    ])
  })

  test('a matching one passes, however the org number was written', () => {
    const result = createOrganizationSchema.parse({
      ...base,
      orgNumber: '5566778899',
      vatNumber: 'SE556677889901'
    })
    expect(result.vatNumber).toBe('SE556677889901')
  })

  test('is optional — not every business is VAT-registered', () => {
    expect(createOrganizationSchema.parse(base).vatNumber).toBeUndefined()
  })
})

describe('bankgiro', () => {
  test.each([
    ['1234566', '123-4566'],
    ['5050-1055', '5050-1055'],
    ['50501055', '5050-1055']
  ])('%p is stored as %p', (input, stored) => {
    expect(bankgiroSchema.parse(input)).toBe(stored)
  })

  test.each(['123456', '123456789', '12a-4567'])('%p is rejected', (input) => {
    expect(bankgiroSchema.safeParse(input).success).toBe(false)
  })

  // The last digit is a Luhn check digit. 123-4567 is the demo's
  // deliberately unpayable number; 5050-1056 is a typo of a real one.
  test.each(['123-4567', '5050-1056'])('%p is rejected: wrong check digit, one message', (input) => {
    const result = bankgiroSchema.safeParse(input)
    expect(result.success).toBe(false)
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'Ogiltigt bankgironummer — kontrollsiffran stämmer inte'
    ])
  })
})

describe('the rest of the organization', () => {
  test('F-skatt defaults to true and payment terms to 30 days', () => {
    const result = createOrganizationSchema.parse(base)
    expect(result.fSkatt).toBe(true)
    expect(result.paymentTermsDays).toBe(30)
  })

  test('the email is normalised like a login email', () => {
    expect(createOrganizationSchema.parse({ ...base, email: ' Faktura@Exempel.SE ' }).email).toBe(
      'faktura@exempel.se'
    )
  })

  test.each([
    ['address', { address: '   ' }],
    ['name', { name: '' }],
    ['paymentTermsDays', { paymentTermsDays: 1.5 }],
    ['paymentTermsDays', { paymentTermsDays: -1 }]
  ])('rejects a bad %s', (_field, override) => {
    expect(createOrganizationSchema.safeParse({ ...base, ...override }).success).toBe(false)
  })

  test.each([
    ['name', 'Exempel AB\r\n#VER "A" 999 20261231 "Påhittad"', 'Namnet får inte innehålla radbrytningar, kontrolltecken eller osynliga tecken'],
    ['name', 'Exempel\tAB', 'Namnet får inte innehålla radbrytningar, kontrolltecken eller osynliga tecken'],
    ['address', 'Storgatan 1\n111 22 Stockholm', 'Adressen ska stå på en rad, utan radbrytningar, kontrolltecken eller osynliga tecken']
  ])('🔒 the %s refuses a line break or other control character', (field, value, message) => {
    // Written into the SIE header and onto every invoice: a line break
    // inside it would start a line of its own (lib/sie.ts neutralises it
    // too; this tells the admin while they can still fix it).
    const result = createOrganizationSchema.safeParse({ ...base, [field]: value })
    expect(result.success).toBe(false)
    expect(result.error!.issues.map((issue) => issue.message)).toEqual([message])
  })

  test('a line break at either end is only whitespace, and is trimmed', () => {
    expect(createOrganizationSchema.parse({ ...base, name: '\nExempel AB\r\n' }).name).toBe('Exempel AB')
  })
})

describe('🇸🇪 every message is Swedish — no check falls back to Zod\'s English default', () => {
  const messagesFor = (input: unknown) =>
    createOrganizationSchema.safeParse(input).error?.issues.map((issue) => issue.message) ?? []
  const looksEnglish = (message: string) =>
    /invalid|expected|received|too (big|small)|required/i.test(message)

  test('missing fields say what to enter', () => {
    expect(messagesFor({})).toEqual([
      'Ange företagets namn',
      'Ange organisationsnummer',
      'Ange företagets adress',
      'Ange e-postadress'
    ])
  })

  test('a field of the wrong type says it is invalid, not that it is missing', () => {
    const messages = messagesFor({
      name: 1,
      orgNumber: 5566778899,
      vatNumber: 1,
      address: 1,
      email: 1,
      bankgiro: 1,
      fSkatt: 'ja',
      paymentTermsDays: '30'
    })
    expect(messages).toHaveLength(8)
    expect(messages).toContain('Ogiltigt organisationsnummer')
    expect(messages.filter(looksEnglish)).toEqual([])
  })

  test('values that are too long', () => {
    const long = 'x'.repeat(400)
    const messages = messagesFor({
      name: long,
      orgNumber: long,
      vatNumber: long,
      address: long,
      email: `${long}@exempel.se`,
      bankgiro: long
    })
    expect(messages).toHaveLength(6)
    expect(messages.filter(looksEnglish)).toEqual([])
  })

  test('input that is not an object at all', () => {
    expect(messagesFor('hej')).toEqual(['Ogiltiga företagsuppgifter'])
  })
})
