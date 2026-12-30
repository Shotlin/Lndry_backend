import fp from 'fastify-plugin'
import fjwt from '@fastify/jwt'
import cookie from '@fastify/cookie'
import { env } from '../config/env.js'
import { query } from '../config/database.js'
import { checkSession } from '../utils/session-guard.js'
import { normalizeActorRole } from '../utils/actor-role.js'

/**
 * Auth plugin — registers JWT + Cookie support
 * Decorates fastify with `authenticate` and `authorize` preHandlers
 */
async function authPlugin(fastify) {
  // Cookie support (for httpOnly refresh token cookie)
  await fastify.register(cookie, {
    secret: env.COOKIE_SECRET || env.JWT_ACCESS_SECRET,
    parseOptions: {},
  })

  // JWT support (only access token verification via this plugin)
  await fastify.register(fjwt, {
    secret: env.JWT_ACCESS_SECRET,
    sign: {
      expiresIn: env.JWT_ACCESS_EXPIRY,
    },
    cookie: {
      cookieName: 'accessToken',
      signed: false,
    },
    // Every request.jwtVerify() (authenticate, optional-auth routes, offering
    // guard) goes through this, so shop-staff tokens can never read as a
    // platform ADMIN anywhere downstream.
    formatUser: normalizeActorRole,
    trusted: async (request, decoded) => {
      const rejected = await checkSession(decoded)
      request.sessionRejection = rejected
      return !rejected
    },
  })

  /**
   * preHandler: Verify JWT from Authorization header or cookie.
   *
   * The signature and expiry check runs `trusted` below, which asks
   * utils/session-guard.js whether the session is still alive: one indexed
   * account lookup (plus one Redis read), so blocked, missing and inactive
   * accounts, ended sessions and stale `session_version` claims are refused.
   * Optional-auth routes call `request.jwtVerify()` directly and therefore
   * treat an ended session as anonymous.
   *
   * Tokens without a `session_version` claim stay accepted while the account
   * is active, unless STRICT_SESSION_VERSION_CHECK is on.
   */
  fastify.decorate('authenticate', async function (request, reply) {
    try {
      await request.jwtVerify()
    } catch (err) {
      const rejected = request.sessionRejection
      if (rejected) {
        return reply.code(rejected.status).send({ success: false, message: rejected.message, code: rejected.code })
      }
      // Anything that is not a token problem (database down) is not a sign-out.
      if (!(err.statusCode === 401 || err.statusCode === 400)) throw err
      return reply.code(401).send({
        success: false,
        message: 'Unauthorized — invalid or expired token',
        code: 'UNAUTHORIZED',
      })
    }
  })

  /**
   * preHandler factory: Check if user has one of the allowed roles
   * Must be used AFTER authenticate
   * Usage: preHandler: [fastify.authenticate, fastify.authorize(['ADMIN'])]
   */
  fastify.decorate('authorize', function (allowedRoles) {
    return async function (request, reply) {
      const { role } = request.user
      if (!allowedRoles.includes(role)) {
        return reply.code(403).send({
          success: false,
          message: 'Forbidden — insufficient permissions',
          code: 'FORBIDDEN',
        })
      }
    }
  })

  /**
   * preHandler: Check if user has ADMIN role
   * Must be used AFTER authenticate
   * Usage: preHandler: [fastify.authenticate, fastify.requireAdmin]
   */
  fastify.decorate('requireAdmin', async function (request, reply) {
    const { role } = request.user
    if (role !== 'ADMIN') {
      return reply.code(403).send({
        success: false,
        message: 'Forbidden — admin access required',
        code: 'FORBIDDEN',
      })
    }
  })

  /**
   * preHandler factory: Check if user has a specific permission via their role
   * Must be used AFTER authenticate
   * Usage: preHandler: [fastify.authenticate, fastify.requireAdmin, fastify.requirePermission('garment_rates.manage')]
   */
  fastify.decorate('requirePermission', function (permission) {
    return async function (request, reply) {
      const { id } = request.user
      const { rows } = await query(
        `SELECT COALESCE(r.permissions, '[]'::jsonb) AS permissions
         FROM users u
         LEFT JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1`,
        [id]
      )
      const perms = rows[0]?.permissions || []
      if (!perms.includes(permission)) {
        return reply.code(403).send({
          success: false,
          message: `Forbidden — requires '${permission}' permission`,
          code: 'PERMISSION_DENIED',
        })
      }
    }
  })
}

export default fp(authPlugin, { name: 'auth' })
