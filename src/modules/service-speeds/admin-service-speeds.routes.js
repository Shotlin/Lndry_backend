import { success } from '../../utils/apiResponse.js'
import { ServiceSpeedsService } from './service-speeds.service.js'

const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } }

/**
 * Admin: create and edit service speeds. Prefix: /api/v1/admin/service-speeds
 * No body schema on purpose (AJV strips undeclared fields) — the service validates.
 */
export default async function adminServiceSpeedsRoutes(fastify) {
  const service = new ServiceSpeedsService()

  fastify.addHook('preHandler', async (request, reply) => {
    await fastify.authenticate(request, reply)
    await fastify.requireAdmin(request, reply)
  })

  fastify.get('/', async (request, reply) => reply.send(success({ speeds: await service.listAll() })))
  fastify.post('/', async (request, reply) => reply.code(201).send(success({ speed: await service.create(request.body) }, 'Service created')))
  fastify.patch('/:id', { schema: { params: idParams } }, async (request, reply) =>
    reply.send(success({ speed: await service.update(request.params.id, request.body) }, 'Service saved')))
  fastify.delete('/:id', { schema: { params: idParams } }, async (request, reply) =>
    reply.send(success({ speed: await service.deactivate(request.params.id) }, 'Service switched off')))
}
