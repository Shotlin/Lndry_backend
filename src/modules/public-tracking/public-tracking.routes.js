import { success, error } from '../../utils/apiResponse.js'
import { PublicTrackingService } from './tracking.service.js'

/** Public, read-only order status for customers. A bad link and a missing order answer the same way. */
export default async function publicTrackingRoutes(fastify) {
  const service = new PublicTrackingService()
  // No response schema on purpose: the serializer would strip fields it does not list.
  fastify.get('/:token', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, res) => {
    const view = await service.byToken(String(request.params.token || '').slice(0, 80))
    if (!view) return res.code(404).send(error('This tracking link is not valid', 'NOT_FOUND'))
    res.header('Cache-Control', 'no-store')
    return res.send(success(view))
  })
}
