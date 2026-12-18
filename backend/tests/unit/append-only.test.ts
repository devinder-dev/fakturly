// append-only.test.ts — no code of ours updates or deletes a ledger or audit row.
//
// `Transaction` and `AuditLog` are history (ADR 56, phase 6): a correction
// is a NEW row, never an edit. The database does not enforce it for these
// two tables, so a scan does — the test that fails the day someone writes
// such a call. Prisma's API and raw SQL alike, through `prisma.` or a
// transaction's `tx.`, in src/ and in the operator scripts in prisma/.
//
// WHOLE FILES, not lines (round 10): a call split over lines
// (`prisma.transaction\n  .updateMany(`) or SQL laid out over several
// (`UPDATE\n  "Transaction"`) is caught. Comments are blanked out first,
// at the places the TypeScript parser says are comments: a regex cannot tell
// a comment from a string — `'https://…'` or `'src/**/*.ts'` would fool it
// — and a wrong guess would silently hide code from the scan. Everything
// else stays byte for byte. (The compiler's printer can drop comments too,
// but it re-quotes strings: `'… "Transaction"'` came out as
// `"… \"Transaction\""`, and the SQL pattern quietly stopped matching.)
//
// The one allowed place is the demo's nightly wipe, which deletes the
// whole stage set at once. It does NOT get to edit: the seed used to
// back-date ledger rows with `transaction.updateMany` after creating them
// (round 6); since phase 6 the services take the moment as a parameter and
// every row is born with its date.

import { describe, test, expect } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import ts from 'typescript'

const FORBIDDEN = [
  /\b(transaction|auditLog)\s*\.\s*(update|updateMany|upsert|delete|deleteMany)\b/g,
  /UPDATE\s+"(Transaction|AuditLog)"/gi,
  /DELETE\s+FROM\s+"(Transaction|AuditLog)"/gi,
  /TRUNCATE[^;`]*"(Transaction|AuditLog)"/gi
]

/** The nightly demo wipe — deletes everything, edits nothing. */
const ALLOWED = [
  { file: 'src/demo/seed.ts', match: 'transaction.deleteMany' },
  { file: 'src/demo/seed.ts', match: 'auditLog.deleteMany' }
]

/**
 * The code of a file with its comments blanked to spaces (newlines kept).
 *
 * Every token's leading and trailing trivia is asked for its comments —
 * the parser knows where tokens are, so a `//` inside a string is never
 * taken for one. A comment it did not find would stay in as "code": a
 * false alarm, loud. Never the other way round: nothing that is not a
 * comment is ever blanked.
 */
function codeOf(text: string, fileName = 'file.ts'): string {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind)
  const chars = text.split('')
  const blank = (ranges: readonly ts.CommentRange[] | undefined) => {
    for (const range of ranges ?? []) {
      for (let i = range.pos; i < range.end; i += 1) if (chars[i] !== '\n') chars[i] = ' '
    }
  }
  const visit = (node: ts.Node) => {
    blank(ts.getLeadingCommentRanges(text, node.getFullStart()))
    blank(ts.getTrailingCommentRanges(text, node.getEnd()))
    for (const child of node.getChildren(source)) visit(child)
  }
  visit(source)
  return chars.join('')
}

/** Every forbidden call in a file's code, each run of whitespace one space. */
function forbiddenCalls(text: string, fileName?: string): string[] {
  const code = codeOf(text, fileName)
  return FORBIDDEN.flatMap((pattern) => [...code.matchAll(pattern)].map((hit) => hit[0].replace(/\s+/g, ' ')))
}

async function sourceFiles(dir: string, recursive: boolean): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = await Promise.all(
    entries.map((entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return recursive && entry.name !== 'generated' ? sourceFiles(path, true) : []
      return /\.(ts|tsx)$/.test(entry.name) ? [path] : []
    })
  )
  return files.flat()
}

describe('📜 the ledger and the audit log are append-only in our code', () => {
  test('no update, upsert or delete of Transaction or AuditLog in src/ or prisma/*.ts — only the demo wipe deletes', async () => {
    const root = join(import.meta.dir, '../..')
    const files = [
      ...(await sourceFiles(join(root, 'src'), true)),
      // The operator scripts: seed, org:create, org:rename, seed:demo.
      ...(await sourceFiles(join(root, 'prisma'), false))
    ]
    expect(files.some((path) => path.endsWith('prisma/seed.ts'))).toBe(true)

    const hits: Array<{ file: string; match: string }> = []
    for (const path of files) {
      for (const match of forbiddenCalls(await readFile(path, 'utf8'), path)) {
        hits.push({ file: relative(root, path), match })
      }
    }
    expect(hits).toEqual(ALLOWED)
  })

  test('the scan catches what it is for — split over lines too — and nothing in a comment', () => {
    // A scan that matches nothing passes for ever; prove each pattern bites.
    const caught = [
      'await prisma.transaction.updateMany({ data: {} })',
      'await tx.auditLog.update({ where: { id } })',
      'await prisma.transaction.upsert({})',
      'await prisma.transaction\n  .updateMany({ data: { createdAt } })',
      'await tx\n  .auditLog\n  .deleteMany()',
      'await prisma.$executeRaw`UPDATE "Transaction" SET "createdAt" = ${at}`',
      'await prisma.$executeRaw`\n  UPDATE\n    "Transaction"\n  SET "createdAt" = ${at}`',
      'await prisma.$executeRaw`DELETE\n  FROM "AuditLog"`',
      'await prisma.$executeRawUnsafe(\'TRUNCATE TABLE "Transaction"\')',
      // A '//' inside a string must not swallow the code after it.
      "const url = 'https://example.se'; await prisma.transaction.update({})"
    ]
    for (const code of caught) expect(forbiddenCalls(code)).not.toEqual([])

    const fine = [
      'await tx.transaction.create({ data })',
      'await prisma.$transaction(async (tx) => tx.invoice.update({}))',
      'await prisma.auditLog.findMany({})',
      '// prisma.transaction.updateMany() — how the seed USED to do it',
      '/* await tx.auditLog.delete({}) */ const kept = 1',
      'const note = "Transaction rows are never updated"'
    ]
    for (const code of fine) expect(forbiddenCalls(code)).toEqual([])
  })
})
