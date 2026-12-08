// dashboard.controller.ts — HTTP for the admin overview.

import type { FastifyReply, FastifyRequest } from 'fastify'
import * as dashboardService from '../services/dashboard.service.ts'
import { formatOre } from '../lib/money.ts'
import { UnauthenticatedError } from '../lib/errors.ts'
import { toActor } from '../types/auth.ts'

/**
 * GET /dashboard
 *
 * Same convention as invoices: exact öre for arithmetic, a formatted string
 * alongside for display. The chart uses the öre; the stat tiles show the
 * strings.
 */
export async function getDashboard(request: FastifyRequest, reply: FastifyReply) {
  const caller = request.authUser
  if (!caller) throw new UnauthenticatedError()

  // The caller's organization, from the verified token — never a parameter
  // the request could choose.
  const dashboard = await dashboardService.getAdminDashboard(toActor(caller).organizationId)

  return reply.code(200).send({
    dashboard: {
      ...dashboard,
      formatted: {
        outstanding: formatOre(dashboard.outstanding.amountOre),
        overdue: formatOre(dashboard.overdue.amountOre),
        invoicedThisMonth: formatOre(dashboard.thisMonth.invoicedOre),
        receivedThisMonth: formatOre(dashboard.thisMonth.receivedOre)
      }
    }
  })
}
