// organization.controller.ts — HTTP for the admin's own company details.
//
// No id in any URL: the organization is the caller's, from the verified
// token. toActor() refuses a customer (403), whose token has no organization.

import type { FastifyReply, FastifyRequest } from 'fastify'
import { clientIp } from '../lib/clientIp.ts'
import { updateOrganizationSchema } from '../validators/organization.validator.ts'
import * as organizationService from '../services/organization.service.ts'
import type { OrganizationRecord } from '../repositories/organization.repository.ts'
import { UnauthenticatedError } from '../lib/errors.ts'
import { toActor, type AuthenticatedUser } from '../types/auth.ts'

/** The company as the API returns it — chosen fields, never the whole row. */
function toPublicOrganization(organization: OrganizationRecord) {
  return {
    id: organization.id,
    name: organization.name,
    orgNumber: organization.orgNumber,
    vatNumber: organization.vatNumber,
    address: organization.address,
    email: organization.email,
    bankgiro: organization.bankgiro,
    fSkatt: organization.fSkatt,
    paymentTermsDays: organization.paymentTermsDays,
    updatedAt: organization.updatedAt
  }
}

function requireCaller(request: FastifyRequest): AuthenticatedUser {
  const caller = request.authUser
  if (!caller) throw new UnauthenticatedError()
  return caller
}

export async function getOrganization(request: FastifyRequest, reply: FastifyReply) {
  const organization = await organizationService.getOwnOrganization(toActor(requireCaller(request)))
  return reply.code(200).send({ organization: toPublicOrganization(organization) })
}

export async function updateOrganization(request: FastifyRequest, reply: FastifyReply) {
  const actor = toActor(requireCaller(request))
  const input = updateOrganizationSchema.parse(request.body)

  const organization = await organizationService.updateOwnOrganization(input, actor, {
    ip: clientIp(request),
    userAgent: request.headers['user-agent']?.slice(0, 500)
  })
  return reply.code(200).send({ organization: toPublicOrganization(organization) })
}
