/** Prefix: /api/v1/privacy */
import crypto from 'node:crypto'
import { success, error } from '../../utils/apiResponse.js'
import { AccountDeletionController } from '../admin/account-deletion/account-deletion.controller.js'
import { AccountDeletionService } from '../admin/account-deletion/account-deletion.service.js'
import { privacyNotice } from './privacy.notice.js'
import * as privacy from './privacy.service.js'
import * as schema from './privacy.schema.js'

const actorOf = (request) => ({
  userId: request.user?.id ?? null,
  role: request.user?.role ?? null,
  ip: request.ip ?? null,
  userAgent: request.headers['user-agent'] ?? null,
})

const limit = (max, timeWindow) => ({ rateLimit: { max, timeWindow } })

// Signed-in limits count per session, not per address: many phones share one mobile-carrier IP.
const perUser = (max, timeWindow) => ({
  rateLimit: {
    max,
    timeWindow,
    keyGenerator: (request) => (request.headers.authorization
      ? crypto.createHash('sha256').update(request.headers.authorization).digest('hex').slice(0, 32)
      : request.ip),
  },
})

export default async function privacyRoutes(fastify) {
  const deletion = new AccountDeletionController(new AccountDeletionService())
  const signedIn = [fastify.authenticate]
  const send = (reply, data, message, code = 200) => reply.code(code).send(success(data, message))

  fastify.get('/notice', { schema: schema.noticeSchema, config: limit(120, '1 minute') }, async (request, reply) =>
    send(reply, privacyNotice(request.query.audience, request.query.lang), 'Privacy notice'))

  fastify.get('/consents', { schema: schema.mine('My consents'), preHandler: signedIn }, async (request, reply) =>
    send(reply, await privacy.getConsents(request.user.id), 'Consents fetched'))

  fastify.post('/consents', { schema: schema.saveConsentsSchema, preHandler: signedIn, config: perUser(30, '1 hour') },
    async (request, reply) =>
      send(reply, await privacy.saveConsents(request.user.id, request.body, actorOf(request)), 'Your choices are saved'))

  fastify.get('/export', { schema: schema.mine('Download my data'), preHandler: signedIn }, async (request, reply) => {
    if (!(await privacy.takeExportSlot(request.user.id))) {
      return reply.code(429).send(error('You can download your data 3 times a day. Please try again tomorrow.', 'RATE_LIMIT_EXCEEDED'))
    }
    return send(reply, await privacy.exportData(request.user.id, actorOf(request)), 'Your data')
  })

  fastify.post('/requests', { schema: schema.createRequestSchema, preHandler: signedIn, config: perUser(10, '1 hour') },
    async (request, reply) =>
      send(reply, await privacy.createRequest(request.user.id, request.body, actorOf(request)), 'Your request is registered', 201))

  fastify.get('/requests', { schema: schema.mine('My requests'), preHandler: signedIn }, async (request, reply) =>
    send(reply, await privacy.listRequests(request.user.id), 'Requests fetched'))

  fastify.get('/nominee', { schema: schema.mine('My nominee'), preHandler: signedIn }, async (request, reply) =>
    send(reply, await privacy.getNominee(request.user.id), 'Nominee fetched'))

  fastify.put('/nominee', { schema: schema.nomineeSchema, preHandler: signedIn, config: perUser(20, '1 hour') },
    async (request, reply) =>
      send(reply, await privacy.saveNominee(request.user.id, request.body, actorOf(request)), 'Nominee saved'))

  fastify.delete('/nominee', { schema: schema.mine('Remove my nominee'), preHandler: signedIn }, async (request, reply) => {
    await privacy.deleteNominee(request.user.id, actorOf(request))
    return send(reply, null, 'Nominee removed')
  })

  fastify.get('/deletion', { schema: schema.mine('Deletion status'), preHandler: signedIn },
    deletion.status.bind(deletion))

  fastify.post('/deletion', { schema: schema.deleteSchema, preHandler: signedIn, config: perUser(10, '1 hour') },
    deletion.deleteWithOtp.bind(deletion))

  fastify.post('/deletion/web', { schema: schema.webDeleteSchema, config: limit(10, '1 hour') },
    deletion.deleteFromWeb.bind(deletion))
}
