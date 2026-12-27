import { success } from '../../utils/apiResponse.js'
import { loadVendorActor, requireVendorPermission } from '../../middlewares/vendor-permission.js'
import { ServiceSpeedsService } from './service-speeds.service.js'

const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } }

/** A laundry's own on/off switches; price and times come from the admin. Prefix: /api/v1/vendor/service-speeds */
export default async function vendorServiceSpeedsRoutes(fastify) {
  const service = new ServiceSpeedsService()

  fastify.addHook('preHandler', fastify.authenticate)
  fastify.addHook('preHandler', async (request, reply) => {
    const actor = await loadVendorActor(request.user.id, request.user.shopId || request.user.vendor_id || null)
    if (!actor) return reply.code(403).send({ success: false, message: 'Not a vendor', code: 'NOT_VENDOR' })
    if (actor.role === 'VENDOR_RIDER') return reply.code(403).send({ success: false, message: 'Captains do not have access to service settings', code: 'FORBIDDEN' })
    request.vendorId = actor.vendorId
  })

  fastify.get('/', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return reply.send(success({ speeds: await service.listForVendorSettings(request.vendorId) }))
  })

  fastify.put('/:id', {
    preHandler: [requireVendorPermission('vendor_services.update', 'vendor_services.create')],
    schema: { params: idParams },
  }, async (request, reply) =>
    reply.send(success({ speed: await service.saveVendorSetting(request.vendorId, request.params.id, request.body) }, 'Saved')))
}
