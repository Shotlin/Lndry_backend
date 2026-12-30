import crypto from 'node:crypto'
import { query } from '../config/database.js'
import { redis } from '../config/redis.js'
import { env } from '../config/env.js'
import { logger } from '../config/logger.js'
import { getSocketIo } from '../plugins/socketio.plugin.js'
import { revokeAllRefreshTokens } from '../modules/auth/refresh-token-store.js'

/**
 * One definition of "is this access token's session still alive", used by the
 * HTTP authenticate gate, optional-auth routes and the Socket.IO handshake.
 */
export const DISCONNECT_CHANNEL = 'lndry:auth:disconnect'
const denyKey = (tokenId) => `lndry:auth:deny:${tokenId}`
const cutoffKey = (userId) => `lndry:auth:cutoff:${userId}`
const PLATFORM_ADMIN_ROLES = new Set(['ADMIN', 'SUPER_ADMIN', 'FINANCE_ADMIN'])

const BLOCKED = { status: 403, code: 'ACCOUNT_BLOCKED', message: 'Account is blocked. Contact support.' }
const ENDED = { status: 401, code: 'SESSION_INVALID', message: 'Session is no longer valid' }

/** Stable id of one access token (tokens issued before `jti` use their claims). */
function tokenId(decoded) {
  if (decoded.jti) return decoded.jti
  return crypto.createHash('sha256').update(`${decoded.id}.${decoded.iat}.${decoded.exp}`).digest('hex').slice(0, 32)
}

/** Longest life any access token can have, in seconds. */
function maxAccessTokenSeconds() {
  const match = /^(\d+)\s*([smhd]?)$/.exec(String(env.JWT_ACCESS_EXPIRY || ''))
  const unit = { s: 1, m: 60, h: 3600, d: 86400 }[match?.[2] || 's']
  return Math.max(24 * 3600, match ? Number(match[1]) * unit : 0)
}

async function readDenyState(decoded) {
  let timer
  try {
    // A Redis outage must not hang or refuse every request: the account row
    // (read alongside) still gates blocked, inactive and re-versioned users.
    return await Promise.race([
      redis.mget(denyKey(tokenId(decoded)), cutoffKey(decoded.id)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 1000) }),
    ])
  } catch (err) {
    logger.warn({ err: err.message }, 'Session denylist unavailable')
    return [null, null]
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Checks a verified access-token payload against the account row. Returns null
 * when the session is alive, otherwise `{ status, code, message }`. Also strips
 * platform-admin rights from shop-staff accounts whose token carries no shop.
 */
export async function checkSession(decoded) {
  if (!decoded?.id) return ENDED

  const [{ rows }, [denied, cutoff]] = await Promise.all([
    query(
      `SELECT is_blocked, is_active, session_version,
              (platform_role IS NULL
                 AND EXISTS (SELECT 1 FROM vendor_employees ve WHERE ve.user_id = u.id)) AS is_shop_account
         FROM users u WHERE u.id = $1 LIMIT 1`,
      [decoded.id]
    ),
    readDenyState(decoded),
  ])
  const row = rows[0]

  if (row?.is_blocked) return BLOCKED
  if (!row || row.is_active === false) return ENDED
  if (denied) return ENDED

  const claim = decoded.session_version
  if (claim === undefined || claim === null) {
    if (env.STRICT_SESSION_VERSION_CHECK || cutoff) return ENDED
  } else if (row.session_version !== claim) {
    return ENDED
  }

  if (row.is_shop_account && !decoded.platform_role && PLATFORM_ADMIN_ROLES.has(decoded.role)
      && process.env.LEGACY_SHOP_STAFF_ADMIN_ROLE !== 'true') {
    decoded.account_role = decoded.role
    decoded.role = 'SHOP_STAFF'
  }
  return null
}

/**
 * The `role` an app sign-in (OTP, refresh, role or shop selection) may put in a
 * token. Platform-admin rights come only from the dashboard's password login:
 * a genuine platform admin gets an ordinary role here. Shop owners and staff,
 * whose account role is also 'ADMIN', keep the role they asked for.
 */
export async function appTokenRole(userId, role) {
  if (!PLATFORM_ADMIN_ROLES.has(role)) return role
  const result = await query(
    `SELECT role, platform_role,
            EXISTS (SELECT 1 FROM vendor_employees ve WHERE ve.user_id = u.id) AS on_roster
       FROM users u WHERE u.id = $1`,
    [userId]
  )
  const user = result?.rows?.[0]
  const platformAdmin = Boolean(user?.platform_role)
    || (PLATFORM_ADMIN_ROLES.has(user?.role) && user.on_roster === false)
  if (!platformAdmin) return role
  return user.on_roster ? 'SHOP_STAFF' : 'CUSTOMER'
}

/** Stop one access token from working, until the moment it would expire anyway. */
export async function denyAccessToken(decoded) {
  if (!decoded?.id) return
  const ttl = decoded.exp ? Math.ceil(decoded.exp - Date.now() / 1000) : maxAccessTokenSeconds()
  if (ttl > 0) await redis.set(denyKey(tokenId(decoded)), '1', 'EX', ttl)
}

/** Drop every live socket of a user, in every API process (workers included). */
export async function disconnectUser(userId) {
  if (!userId) return
  getSocketIo()?.local.in(`user:${userId}`).disconnectSockets(true)
  try {
    await redis.publish(DISCONNECT_CHANNEL, String(userId))
  } catch (err) {
    logger.warn({ err: err.message, userId }, 'Socket disconnect broadcast failed')
  }
}

/** Sign the user out of everything: access tokens, refresh tokens and sockets. */
export async function endAllSessions(userId) {
  await query('UPDATE users SET session_version = COALESCE(session_version, 1) + 1 WHERE id = $1', [userId])
  await redis.set(cutoffKey(userId), '1', 'EX', maxAccessTokenSeconds())
  await revokeAllRefreshTokens(userId)
  await disconnectUser(userId)
}
