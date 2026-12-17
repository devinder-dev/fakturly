// append-only.test.ts — src/ never updates or deletes a ledger or audit row.
//
// `Transaction` and `AuditLog` are history (ADR 56, phase 6): a
// correction is a NEW row, never an edit. The database does not enforce it
// for these two tables, so a grep does — the test that fails the day
// someone writes such a line. Prisma's API and raw SQL alike, through
// `prisma.` or a transaction's `tx.`.
//
// The one allowed place is the demo's nightly wipe, which deletes the
// whole stage set at once. It does NOT get to edit: the seed used to
// back-date ledger rows with `transaction.updateMany` after creating them
// (round 6); since phase 6 the services take the moment as a parameter and
// every row is born with its date.

import { describe, test, expect } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'

const FORBIDDEN = [
  /\b(transaction|auditLog)\s*\.\s*(update|updateMany|upsert|delete|deleteMany)\b/,
  /UPDATE\s+"(Transaction|AuditLog)"/i,
  /DELETE\s+FROM\s+"(Transaction|AuditLog)"/i,
  /TRUNCATE[^;]*"(Transaction|AuditLog)"/i
]

/** The nightly demo wipe — deletes everything, edits nothing. */
const ALLOWED = [
  { file: 'src/demo/seed.ts', line: 'await tx.transaction.deleteMany()' },
  { file: 'src/demo/seed.ts', line: 'await tx.auditLog.deleteMany()' }
]

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = await Promise.all(
    entries.map((entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return entry.name === 'generated' ? [] : sourceFiles(path)
      return /\.(ts|tsx)$/.test(entry.name) ? [path] : []
    })
  )
  return files.flat()
}

describe('📜 the ledger and the audit log are append-only in src/', () => {
  test('no update, upsert or delete of Transaction or AuditLog — only the demo wipe deletes', async () => {
    const root = join(import.meta.dir, '../..')
    const hits: Array<{ file: string; line: string }> = []
    for (const path of await sourceFiles(join(root, 'src'))) {
      for (const line of (await readFile(path, 'utf8')).split('\n')) {
        const code = line.trim()
        if (code.startsWith('//') || code.startsWith('*')) continue
        if (FORBIDDEN.some((pattern) => pattern.test(code))) hits.push({ file: relative(root, path), line: code })
      }
    }
    expect(hits).toEqual(ALLOWED)
  })

  test('the patterns catch what they are for', () => {
    // A grep that matches nothing passes for ever; prove each one bites.
    const caught = [
      'await prisma.transaction.updateMany({',
      'await tx.auditLog.update({ where: { id } })',
      'await prisma.transaction.upsert({',
      'await prisma.$executeRaw`UPDATE "Transaction" SET "createdAt" = ${at}`',
      'await prisma.$executeRaw`DELETE FROM "AuditLog"`',
      'TRUNCATE TABLE "Transaction"'
    ]
    for (const line of caught) expect(FORBIDDEN.some((pattern) => pattern.test(line))).toBe(true)

    const fine = ['await tx.transaction.create({', 'await prisma.$transaction(async (tx) => {', 'await prisma.auditLog.findMany({']
    for (const line of fine) expect(FORBIDDEN.some((pattern) => pattern.test(line))).toBe(false)
  })
})
