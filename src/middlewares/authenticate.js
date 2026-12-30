/**
 * Standalone authenticate preHandler for places that import it directly.
 * It is the same gate as `fastify.authenticate` (see plugins/auth.plugin.js).
 */
export async function authenticate(request, reply) {
  return request.server.authenticate(request, reply)
}
