// demo-guard.test.ts — which organizations the demo's wipe may delete, and
// the operator command that must never create one it would.
//
// The rules are pure (src/demo/guard.ts), so they are tested here without a
// database. The wipe itself, refusing and locking, is tested against a real
// one in tests/integration/demo-seed.test.ts (gated by ALLOW_DB_WIPE).

import { describe, test, expect } from 'bun:test'
import { resolve } from 'node:path'
import { DEMO_ORG_NUMBERS, isDemoOrgNumber, mayWipeUnknownOrganizations } from '../../src/demo/guard.ts'

describe('mayWipeUnknownOrganizations', () => {
  test('🛡️ the default is NO — in development too (round 10)', () => {
    expect(mayWipeUnknownOrganizations({ production: false, envFlag: false })).toBe(false)
    expect(mayWipeUnknownOrganizations({ production: false, allowUnknownOrganizations: false, envFlag: false })).toBe(false)
  })

  test('outside production, an explicit opt-out — the option or the env flag — says yes', () => {
    expect(mayWipeUnknownOrganizations({ production: false, allowUnknownOrganizations: true, envFlag: false })).toBe(true)
    expect(mayWipeUnknownOrganizations({ production: false, envFlag: true })).toBe(true)
  })

  test('in production, nothing says yes', () => {
    for (const allowUnknownOrganizations of [undefined, false, true]) {
      for (const envFlag of [false, true]) {
        expect(mayWipeUnknownOrganizations({ production: true, allowUnknownOrganizations, envFlag })).toBe(false)
      }
    }
  })
})

describe('the demo organisationsnummer', () => {
  test('are the two demo companies, as the schema stores them', () => {
    expect([...DEMO_ORG_NUMBERS]).toEqual(['559123-4561', '559214-8067'])
    expect(DEMO_ORG_NUMBERS.every(isDemoOrgNumber)).toBe(true)
    expect(isDemoOrgNumber('556036-0793')).toBe(false)
  })
})

describe('🛡️ org:create refuses the demo\'s numbers (round 10)', () => {
  const BACKEND = resolve(import.meta.dir, '../..')

  function orgCreate(orgNumber: string) {
    const result = Bun.spawnSync({
      cmd: [
        'bun', 'prisma/create-organization.ts',
        '--name', 'Riktigt Bolag AB',
        '--org-number', orgNumber,
        '--address', 'Storgatan 1, 111 22 Stockholm',
        '--email', 'faktura@riktigt.example.se'
      ],
      cwd: BACKEND,
      env: { ...process.env, NODE_ENV: 'development' }
    })
    return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString() }
  }

  // Refused after the schema has normalised the number and before anything
  // is written, so the spelling does not matter and no row is created —
  // the message is the proof: a database conflict would say something else.
  test.each(['559214-8067', '5592148067', '559123-4561'])('%s is refused', (orgNumber) => {
    const { exitCode, output } = orgCreate(orgNumber)
    expect(exitCode).toBe(1)
    expect(output).toContain('belongs to the demo dataset')
  })
})
