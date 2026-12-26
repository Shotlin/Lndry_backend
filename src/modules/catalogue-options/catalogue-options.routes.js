import { success } from '../../utils/apiResponse.js'
import { sendCaughtError } from '../../utils/db-errors.js'
import { requireVendorPermission } from '../../middlewares/vendor-permission.js'
import { VendorsRepository } from '../vendors/vendors.repository.js'
import { CatalogueOptionsService } from './catalogue-options.service.js'

// No body schemas on purpose (AJV strips undeclared fields) — the service validates.
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } }

const answer = (work, message, status = 200) => async (request, reply) => {
  try {
    return reply.code(status).send(success(await work(request), message))
  } catch (err) {
    return sendCaughtError(reply, err, 'Could not save. Try again.')
  }
}

/** A laundry adds its own priced items. Prefix: /api/v1/vendor/items */
export async function vendorItemsRoutes(fastify) {
  const service = new CatalogueOptionsService()
  const vendors = new VendorsRepository()
  const vendorOf = async (request) => {
    const vendor = await vendors.findByUserId(request.user.id)
    if (!vendor) throw { statusCode: 404, message: 'Vendor profile not found' }
    return vendor
  }

  fastify.get('/options', {
    preHandler: [fastify.authenticate, requireVendorPermission('vendor_services.view', 'shop_orders.reevaluate')],
  }, answer(async (request) => service.forVendor(await vendorOf(request)), 'Item options fetched'))

  fastify.post('/', {
    preHandler: [fastify.authenticate, requireVendorPermission('vendor_services.update')],
  }, answer(async (request) => service.addItem(await vendorOf(request), request.body, request.user.id), 'Item saved', 201))
}

/** Admin: the services, units and vendor-made categories. Prefix: /api/v1/admin/catalogue-options */
export async function adminCatalogueOptionsRoutes(fastify) {
  const service = new CatalogueOptionsService()

  fastify.addHook('preHandler', async (request, reply) => {
    await fastify.authenticate(request, reply)
    await fastify.requireAdmin(request, reply)
  })

  fastify.get('/', answer(() => service.listAll(), 'Catalogue options fetched'))
  // Shared categories are created on /service-categories, where they also get a picture.
  for (const kind of ['services', 'units']) {
    fastify.post(`/${kind}`, answer((request) => service.create(kind, request.body, request.user.id), 'Added', 201))
  }
  for (const kind of ['services', 'units', 'categories']) {
    fastify.patch(`/${kind}/:id`, { schema: { params: idParams } },
      answer((request) => service.update(kind, request.params.id, request.body, request.user.id), 'Saved'))
  }
}
