import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'

import { env } from '../../../config/env.js'
import { query } from '../../../config/database.js'
import { ERROR_CODES } from '../../../constants/errors.js'

/**
 * The token between "password accepted" and "authenticator code accepted".
 *
 * It is signed with its own key, so nothing that verifies ordinary access tokens (API routes,
 * sockets, document links) accepts it. Only the two-factor routes understand it.
 */

const secret = () => crypto.createHmac('sha256', env.JWT_ACCESS_SECRET).update('mfa-pending').digest('hex')

export function signMfaToken(payload, expiresIn) {
  return jwt.sign(payload, secret(), { expiresIn })
}

function readToken(request) {
  const header = request.headers.authorization
  if (header?.startsWith('Bearer ')) return header.slice(7)
  return request.cookies?.accessToken || null
}

function readMfaClaims(token) {
  if (!token) return null
  try {
    const claims = jwt.verify(token, secret(), { algorithms: ['HS256'] })
    return claims.role === 'MFA_PENDING' ? claims : null
  } catch {
    return null
  }
}

/** preHandler: accept a pending two-factor token, otherwise require an ordinary session. */
export function mfaOrAuthenticate(fastify) {
  return async function (request, reply) {
    const claims = readMfaClaims(readToken(request))
    if (!claims) return fastify.authenticate(request, reply)

    const { rows: [user] } = await query(
      'SELECT is_active, is_blocked, session_version FROM users WHERE id = $1',
      [claims.id]
    )
    if (!user || user.is_active === false || user.is_blocked || user.session_version !== claims.session_version) {
      return reply.code(401).send({ success: false, message: 'Session is no longer valid', code: ERROR_CODES.SESSION_INVALID })
    }
    request.user = claims
  }
}
