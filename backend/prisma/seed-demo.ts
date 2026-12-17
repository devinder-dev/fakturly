// seed-demo.ts — rebuilds the showcase dataset from the command line.
//
// Run:  bun run seed:demo
//
// Everything about WHAT is created lives in src/demo/seed.ts, so the nightly
// reset job and this command produce byte-for-byte the same dataset. This
// file only adds a terminal-friendly summary and a clean exit.
//
// It WIPES the database first. That is the point in the demo and on a
// developer's machine, and exactly why src/demo/seed.ts refuses to run in
// production without DEMO_MODE — and refuses anywhere while the database
// holds a company the demo did not seed. On a local database full of test
// companies, and never in production:
//
//   ALLOW_WIPE_UNKNOWN_ORGS=1 bun run seed:demo

import 'dotenv/config'
import { prisma } from '../src/lib/prisma.ts'
import { redis } from '../src/lib/redis.ts'
import { resetDemoData, DEMO_ACCOUNTS } from '../src/demo/seed.ts'

async function main() {
  const summary = await resetDemoData()

  console.log('Demo dataset ready.\n')
  for (const organization of summary.byOrganization) {
    console.log(`  ${organization.name}`)
    console.log(`    clients   ${organization.clients}`)
    console.log(`    documents ${organization.invoices}  (${organization.paid} paid, ${organization.overdue} overdue, ${organization.reminded} reminded, ${organization.credited} credited, ${organization.drafts} draft)`)
  }
  console.log(`  logins    ${summary.users}  (a customer of both companies has one)`)
  console.log('\nLog in as:')
  for (const account of [DEMO_ACCOUNTS.admin, DEMO_ACCOUNTS.otherAdmin, DEMO_ACCOUNTS.client]) {
    console.log(`  ${account.label}`)
    console.log(`    ${account.email}  /  ${account.password}`)
  }
}

main()
  .catch((error) => {
    console.error('Demo seed failed:', error instanceof Error ? error.message : error)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
    await redis.quit()
  })
