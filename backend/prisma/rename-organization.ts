// rename-organization.ts — changes a tenant's company name, from the command line.
//
// Run:
//   bun run org:rename --org-number 556677-8899 --name "Bergström & Co Konsult AB"
//
// Why only here: the name is printed on every invoice and in every email we
// send for the company, from Fakturly's own domain. An admin who could
// rename their company "Skatteverket" or "Klarna" could phish in our name,
// so the name is operator-only, like the organisationsnummer (owner's
// decision, 2026-12-09; ADR 56). The operator renames on the company's
// request, after checking that the new name is really theirs (Bolagsverket).
//
// The same validator and service as everything else: the name passes the
// rule it passed at creation, and the change is audited as
// ORGANIZATION_CHANGED, from → to, under the organization — its admins see
// it in their own audit view. Invoices already issued keep their name.

import 'dotenv/config'
import { parseArgs } from 'node:util'
import { ZodError } from 'zod'
import { prisma } from '../src/lib/prisma.ts'
import { redis } from '../src/lib/redis.ts'
import { renameOrganization } from '../src/services/organization.service.ts'
import { AppError } from '../src/lib/errors.ts'

async function main() {
  const { values } = parseArgs({
    options: {
      'org-number': { type: 'string' },
      name: { type: 'string' }
    },
    // A typo like --namn is an error, not a rename to nothing.
    strict: true
  })

  const organization = await renameOrganization(values['org-number'] ?? '', values.name ?? '')

  // The organisationsnummer is not echoed back (see create-organization.ts).
  console.log(`Organization ${organization.id} is now called ${organization.name}`)
}

main()
  .catch((error) => {
    if (error instanceof ZodError) {
      console.error('Invalid input:')
      for (const issue of error.issues) {
        console.error(`  ${issue.path.join('.') || '(input)'}: ${issue.message}`)
      }
    } else if (error instanceof AppError) {
      console.error(error.message)
    } else {
      console.error('Failed:', error instanceof Error ? error.message : error)
    }
    process.exitCode = 1
  })
  .finally(async () => {
    // Both connections, or the command never exits: the organization
    // service's send limits open Redis at import (round 10 found the
    // command hanging after its output, success or failure).
    await prisma.$disconnect()
    await redis.quit()
  })
