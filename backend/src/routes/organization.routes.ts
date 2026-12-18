// organization.routes.ts — the admin's own company: GET and PATCH /organization.
//
// No :id. An admin belongs to exactly one organization and it is in their
// token, so there is nothing to choose — and a route that takes no id cannot
// be aimed at another tenant. Creating an organization is not here at all:
// that is an operator decision (`bun run org:create`).

import type { FastifyInstance } from 'fastify'
import * as organizationController from '../controllers/organization.controller.ts'
import { authenticate } from '../middleware/authenticate.ts'
import { authorize } from '../middleware/authorize.ts'

export default async function organizationRoutes(app: FastifyInstance) {
  app.get(
    '/organization',
    { onRequest: [authenticate, authorize('ADMIN')] },
    organizationController.getOrganization
  )

  /**
   * PATCH /organization — the seller on drafts and on every invoice issued
   * from now on. An issued invoice keeps the seller frozen on it.
   */
  app.patch(
    '/organization',
    { onRequest: [authenticate, authorize('ADMIN')] },
    organizationController.updateOrganization
  )
}
