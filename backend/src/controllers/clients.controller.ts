// clients.controller.ts — HTTP for client endpoints.

import type { FastifyReply, FastifyRequest } from 'fastify'
import { clientIp } from '../lib/clientIp.ts'
import { createClientSchema } from '../validators/auth.validator.ts'
import {
  idParamSchema,
  listQuerySchema,
  updateClientSchema
} from '../validators/client.validator.ts'
import * as clientService from '../services/client.service.ts'
import { UnauthenticatedError } from '../lib/errors.ts'
import type { ClientRecord } from '../repositories/client.repository.ts'
import { toActor, type AuthenticatedUser } from '../types/auth.ts'

/**
 * Shapes a client for the API.
 *
 * Explicit rather than returning the row directly, so a column added to the
 * model later — an internal note, a credit rating — is not exposed the moment
 * it exists. Adding a field to a response should be a decision, not a
 * side effect.
 */
function toPublicClient(client: ClientRecord) {
  return {
    id: client.id,
    name: client.name,
    email: client.email,
    phone: client.phone,
    address: client.address,
    createdAt: client.createdAt
  }
}

/**
 * A client as its seller's admins see it: the public shape, plus whether
 * the person has signed in since this seller added them ("inbjudan ej
 * accepterad" on the clients page). A boolean, not the date — the admin
 * needs to know whether to resend, not when someone logged in. Per record:
 * it never says anything about the login's dealings with other sellers.
 */
function toAdminClient(client: ClientRecord) {
  return { ...toPublicClient(client), inviteAccepted: client.firstSignInAt !== null }
}

function requireCaller(request: FastifyRequest): AuthenticatedUser {
  const caller = request.authUser
  if (!caller) throw new UnauthenticatedError()
  return caller
}

function requestContext(request: FastifyRequest) {
  return {
    ip: clientIp(request),
    userAgent: request.headers['user-agent']?.slice(0, 500)
  }
}

// ─────────────────────────────────────────────────────────────

export async function createClient(request: FastifyRequest, reply: FastifyReply) {
  // The schema has no `role` field at all, so an attacker adding
  // "role": "ADMIN" to the body gets it silently stripped — Zod drops unknown
  // keys. Privilege escalation is not blocked by a check here; it is
  // structurally impossible.
  const input = createClientSchema.parse(request.body)
  const admin = requireCaller(request)

  const created = await clientService.createClient(
    input,
    toActor(admin),
    requestContext(request)
  )

  // 201 Created, and deliberately no temporary password in the response —
  // nor the login's id. Whether the address already had a login (as another
  // seller's customer) must not be readable from this response, and a cuid
  // begins with its creation time: an "old" id would say exactly that.
  return reply.code(201).send({
    client: {
      id: created.clientId,
      email: created.email,
      name: created.name
    }
  })
}

export async function listClients(request: FastifyRequest, reply: FastifyReply) {
  const { limit, offset } = listQuerySchema.parse(request.query)

  const admin = requireCaller(request)

  const { clients, total } = await clientService.listClients(toActor(admin), limit, offset)

  return reply.code(200).send({
    clients: clients.map(toAdminClient),
    pagination: { total, limit, offset }
  })
}

/**
 * GET /clients/:id
 *
 * Reachable by both roles. The service decides whether this caller may see
 * this particular row, and answers 404 rather than 403 when they may not —
 * see getClientForCaller for why.
 */
export async function getClient(request: FastifyRequest, reply: FastifyReply) {
  const { id } = idParamSchema.parse(request.params)
  const caller = requireCaller(request)

  const client = await clientService.getClientForCaller(id, caller)

  // The customer reading their own record gets the public shape: the flag
  // is the seller's working note, not part of the customer's data.
  return reply.code(200).send({ client: caller.role === 'ADMIN' ? toAdminClient(client) : toPublicClient(client) })
}

/**
 * GET /clients/me
 *
 * Takes no id at all, which is the point: an endpoint with no id cannot have
 * an IDOR bug. The client portal should use this rather than looking up its
 * own ids and passing them back.
 *
 * A list: one record per seller the caller buys from (ADR 56), each naming
 * its seller so the portal can group invoices by it.
 */
export async function getOwnClients(request: FastifyRequest, reply: FastifyReply) {
  const caller = requireCaller(request)
  const clients = await clientService.getOwnClients(caller)

  return reply.code(200).send({
    clients: clients.map((client) => ({
      ...toPublicClient(client),
      seller: { id: client.organization.id, name: client.organization.name }
    }))
  })
}

export async function updateClient(request: FastifyRequest, reply: FastifyReply) {
  const { id } = idParamSchema.parse(request.params)
  const fields = updateClientSchema.parse(request.body)
  const admin = requireCaller(request)

  const updated = await clientService.updateClient(
    id,
    fields,
    toActor(admin),
    requestContext(request)
  )

  return reply.code(200).send({ client: toAdminClient(updated) })
}

export async function resendInvite(request: FastifyRequest, reply: FastifyReply) {
  const { id } = idParamSchema.parse(request.params)
  const admin = requireCaller(request)

  await clientService.resendInvite(id, toActor(admin), requestContext(request))

  // 202 Accepted and nothing else: the body must not say WHICH email went
  // out, or whether a password link did.
  return reply.code(202).send({ status: 'accepted' })
}
