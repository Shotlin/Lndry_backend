// PHASE 1 SCOPE: No live tracking for customers. 
// Rider uses external Google Maps for navigation.
// Customer sees status timeline only (not GPS coordinates).

import fp from 'fastify-plugin'
import { Server } from 'socket.io'
import { createAdapter } from '@socket.io/redis-adapter'
import { env } from '../config/env.js'
import { logger } from '../config/logger.js'
import jwt from 'jsonwebtoken'
import { redis } from '../config/redis.js'
import { query } from '../config/database.js'
import { normalizeActorRole } from '../utils/actor-role.js'
import { buildOriginChecker, parseCookieHeader } from '../utils/origin-allowlist.js'
import { checkSession, DISCONNECT_CHANNEL } from '../utils/session-guard.js'

export { disconnectUser } from '../utils/session-guard.js'

const RIDER_LOCATION_PREFIX = 'rider:location:'
const RIDER_LOCATION_TTL = 300 // 5 minutes
let activeIo = null

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * True when the socket's user is a party to the order: the customer who placed
 * it, the vendor (shop) it belongs to, an assigned rider, or platform HQ.
 */
async function canTrackOrder(user, orderId) {
  if (!user?.id) return false
  if (user.platform_role) return true
  if (user.role === 'ADMIN') return true // genuine HQ tokens only — shop staff are normalised to SHOP_STAFF
  const { rows } = await query(
    `SELECT o.user_id, o.vendor_id,
            EXISTS (SELECT 1 FROM order_assignments da WHERE da.order_id = o.id AND da.rider_id = $2) AS is_assigned_rider
       FROM orders o WHERE o.id = $1`,
    [orderId, user.id]
  )
  const order = rows[0]
  if (!order) return false
  if (order.user_id === user.id) return true
  if (order.is_assigned_rider) return true
  const shopId = user.shopId || user.vendor_id
  return Boolean(shopId && order.vendor_id === shopId)
}


export function getSocketIo() {
  return activeIo
}

/**
 * Broadcast a job offer to every rider in `riderIds` at once, via each
 * rider's personal `user:{id}` room (joined by every authenticated socket
 * regardless of role, so this works for a VENDOR_RIDER session same as
 * any other). First rider to call the accept endpoint wins; everyone
 * else's copy of the prompt just goes stale (the client finds out via a
 * 409 if they try to accept after someone else already claimed it).
 *
 * A plain exported function (not a fastify decorator) so it works
 * identically whether called from an HTTP route (the `api` container,
 * which has a live `io` via `getSocketIo()`) or from a BullMQ job handler
 * (`src/workers/processors.js`'s `rider-broadcast-timeout`, which may run
 * in the separate `worker` container with no live socket server at all —
 * `getSocketIo()` returns null there and this silently no-ops, the same
 * accepted limitation `processors.js` already has for its other
 * `io`-emitting job types).
 */
export function emitJobOfferedToRiders(riderIds, payload) {
  const io = getSocketIo()
  if (!io) return
  if (!Array.isArray(riderIds) || riderIds.length === 0) return
  const data = { timestamp: new Date().toISOString(), ...payload }
  for (const riderId of riderIds) {
    if (riderId) io.to(`user:${riderId}`).emit('job:offered', data)
  }
  logger.info({ riderCount: riderIds.length, orderId: payload?.orderId }, 'Job offer broadcast to riders')
}

export function emitSectionUpdate(io, tabKey, action) {
  if (!io) return

  io.to('themes:live').emit('section:update', {
    tab_key: tabKey,
    action,
    timestamp: Date.now(),
  })
  logger.info({ tabKey, action }, 'Section update broadcasted to all users')
}

/**
 * Socket.IO plugin for Fastify
 * Handles realtime: rider location, order status, notifications, multi-vendor events
 *
 * Rooms:
 *   user:{userId}       — personal room for order updates + notifications
 *   order:{orderId}     — order tracking room (customer + rider + admin)
 *   riders:online       — all online riders (admin dashboard)
 *   shop:{shopId}       — shop dashboard users (vendor-scoped events)
 *   hq:global           — HQ users (cross-shop monitoring)
 *   customer:{userId}   — customer app (delivery tracking)
 *   rider:{riderId}     — rider app (assignment/delivery events)
 *   admin:dashboard     — legacy admin dashboard
 *   themes:live         — all users (theme updates)
 */
async function socketioPlugin(fastify) {
  const isOriginAllowed = buildOriginChecker()

  const io = new Server(fastify.server, {
    // A WebSocket upgrade is not subject to CORS, so browser Origins are checked
    // explicitly (same list as the REST API). Without this, any web page could
    // open a socket using a signed-in admin's session cookie.
    allowRequest: (req, callback) => callback(null, isOriginAllowed(req.headers.origin)),
    cors: {
      origin: (origin, cb) => cb(null, isOriginAllowed(origin)),
      methods: ['GET', 'POST'],
      credentials: true,
    },
    maxHttpBufferSize: 1e5, // 100 KB — events here are tiny; stops memory-pressure abuse
    connectTimeout: 20000,
    pingTimeout: 60000,
    pingInterval: 25000,
    transports: ['websocket', 'polling'],
  })

  // ─── REDIS ADAPTER ────────────────────────────────────
  // Without this, room broadcasts (io.to(...).emit(...)) only reach
  // sockets connected to the *same* process — fine today at a single
  // instance, but silently drops events the moment the API runs as more
  // than one process/container (e.g. PM2 cluster mode). Two dedicated
  // ioredis connections (pub/sub can't share a connection with regular
  // commands), closed alongside `io` in the existing onClose hook below.
  const pubClient = redis.duplicate()
  const subClient = redis.duplicate()
  io.adapter(createAdapter(pubClient, subClient))

  // ─── AUTH MIDDLEWARE ──────────────────────────────────
  io.use(async (socket, next) => {
    // Mobile apps send the token explicitly. The admin dashboard keeps its access
    // token in an httpOnly cookie (JS cannot read it), which the browser attaches
    // to the handshake itself.
    const token =
      socket.handshake.auth?.token ||
      socket.handshake.headers?.authorization?.replace('Bearer ', '') ||
      parseCookieHeader(socket.handshake.headers?.cookie).accessToken

    if (!token) {
      return next(new Error('Authentication required'))
    }

    try {
      const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET)
      const ended = await checkSession(decoded)
      // Apps sign out on SESSION_INVALID; a merely expired token never says it.
      if (ended) {
        const refusal = new Error(`SESSION_INVALID: Invalid session (${ended.code})`)
        refusal.data = { code: ended.code }
        return next(refusal)
      }
      socket.user = normalizeActorRole(decoded) // { id, phone, role }
      next()
    } catch (err) {
      logger.warn({ err: err.message }, 'Socket auth failed')
      next(new Error('Invalid or expired token'))
    }
  })

  // Sign-out-everywhere, deletion and blocking can happen in another process
  // (another API instance or the worker): each process drops its own sockets.
  const sessionEvents = redis.duplicate()
  try {
    sessionEvents.on('message', (_channel, userId) => {
      io.local.in(`user:${userId}`).disconnectSockets(true)
    })
    sessionEvents.subscribe(DISCONNECT_CHANNEL).catch((err) => {
      logger.warn({ err: err.message }, 'Session event subscription failed')
    })
  } catch (err) {
    logger.warn({ err: err.message }, 'Session event subscription unavailable')
  }

  // ─── CONNECTION HANDLER ──────────────────────────────
  io.on('connection', (socket) => {
    const { id: userId, role, platform_role, shopId } = socket.user

    logger.info({ userId, socketId: socket.id, role, platform_role, shopId }, 'Socket connected')

    // Auto-join personal room
    socket.join(`user:${userId}`)

    // ─── MULTI-VENDOR ROOM SCOPING (Task 14.1) ──────
    // HQ users (platform_role set) join hq:global for cross-shop events
    if (platform_role) {
      socket.join('hq:global')
      logger.debug({ userId, room: 'hq:global' }, 'Joined HQ global room')
    }

    // Shop-scoped dashboard users join shop:{shopId} for shop-specific events
    if (shopId) {
      socket.join(`shop:${shopId}`)
      logger.debug({ userId, shopId, room: `shop:${shopId}` }, 'Joined shop room')
    }

    // A token without shopId (e.g. a plain login or a refreshed token) used to
    // mean the vendor never joined their shop room and so never heard about
    // new orders in realtime. Resolve the shop(s) from the database instead.
    if (!shopId && !platform_role && role !== 'CUSTOMER') {
      query(
        `SELECT DISTINCT vendor_id FROM vendor_employees WHERE user_id = $1 AND is_active = true`,
        [userId]
      )
        .then(({ rows }) => {
          for (const r of rows) {
            if (r.vendor_id) socket.join(`shop:${r.vendor_id}`)
          }
          if (rows.length) logger.debug({ userId, shops: rows.length }, 'Joined shop room(s) from DB')
        })
        .catch((err) => logger.warn({ err: err.message, userId }, 'Shop room lookup failed'))
    }

    // Customer users join customer:{userId} for personal delivery updates
    if (role === 'CUSTOMER') {
      socket.join(`customer:${userId}`)
    }

    // Rider users join rider:{userId} for assignment/delivery events
    if (role === 'RIDER') {
      socket.join(`rider:${userId}`)
    }

    // ─── RIDER EVENTS ────────────────────────────────
    if (role === 'RIDER') {
      socket.join('riders:online')

      // Rider goes offline
      socket.on('rider:offline', async () => {
        await redis.del(`${RIDER_LOCATION_PREFIX}${userId}`)
        socket.leave('riders:online')
        logger.info({ userId }, 'Rider went offline')
      })
    }

    // ─── ORDER TRACKING ──────────────────────────────
    // A tracking room carries live order updates (addresses, status, rider
    // movement), so a socket may only join the room of an order it is a party
    // to. Previously any logged-in socket could subscribe to any order id.
    socket.on('order:track', async (orderId) => {
      if (typeof orderId !== 'string' || !UUID_REGEX.test(orderId)) return
      try {
        if (await canTrackOrder(socket.user, orderId)) {
          socket.join(`order:${orderId}`)
          logger.debug({ userId, orderId }, 'Joined order tracking room')
        } else {
          logger.warn({ userId, orderId }, 'Socket order:track denied — not a party to this order')
        }
      } catch (err) {
        logger.warn({ err: err.message, userId, orderId }, 'Socket order:track check failed')
      }
    })

    socket.on('order:untrack', (orderId) => {
      if (orderId) {
        socket.leave(`order:${orderId}`)
      }
    })

    // ─── ADMIN EVENTS ────────────────────────────────
    if (role === 'ADMIN') {
      socket.join('admin:dashboard')
    }

    // ─── THEME EVENTS ────────────────────────────────
    // All authenticated users join themes:live room for real-time theme updates
    socket.join('themes:live')

    // ─── DISCONNECT ──────────────────────────────────
    socket.on('disconnect', async (reason) => {
      logger.info({ userId, socketId: socket.id, reason }, 'Socket disconnected')

      // Clean up rider location on disconnect
      if (role === 'RIDER') {
        await redis.del(`${RIDER_LOCATION_PREFIX}${userId}`)
      }
    })
  })

  // ─── DECORATE FASTIFY ────────────────────────────────
  fastify.decorate('io', io)
  activeIo = io

  // Helper: emit order status update to customer + rider + admin
  fastify.decorate('emitOrderUpdate', (orderId, userIdsOrData, maybeData) => {
    const payload = maybeData === undefined ? userIdsOrData : maybeData
    const userIds = maybeData === undefined
      ? []
      : Array.isArray(userIdsOrData)
        ? userIdsOrData.filter(Boolean)
        : userIdsOrData
          ? [userIdsOrData]
          : []
    const data = {
      orderId,
      timestamp: new Date().toISOString(),
      ...(payload || {}),
    }

    io.to(`order:${orderId}`).emit('order:status', data)
    for (const userId of userIds) {
      io.to(`user:${userId}`).emit('order:status', data)
    }
    io.to('admin:dashboard').emit('order:status', data)
  })

  fastify.decorate('emitOrderAssignedToRider', (riderId, data) => {
    if (!riderId) return
    io.to(`user:${riderId}`).emit('order:assigned', data)
  })

  fastify.decorate('emitOrderExpiredToRider', (riderId, data) => {
    if (!riderId) return
    io.to(`user:${riderId}`).emit('order:expired', data)
  })


  // Helper: send personal notification to user
  fastify.decorate('emitNotification', (userId, notification) => {
    io.to(`user:${userId}`).emit('notification', notification)
  })

  // Helper: get rider's latest location from Redis
  fastify.decorate('getRiderLocation', async (riderId) => {
    const data = await redis.get(`${RIDER_LOCATION_PREFIX}${riderId}`)
    return data ? JSON.parse(data) : null
  })

  // ─── ADMIN DASHBOARD EVENTS ──────────────────────────
  // Helper: emit new order alert to admin dashboard
  fastify.decorate('emitDashboardNewOrder', (order) => {
    io.to('admin:dashboard').emit('dashboard:new_order', order)
  })

  // Helper: emit low stock alert to admin dashboard
  fastify.decorate('emitDashboardLowStock', (product) => {
    io.to('admin:dashboard').emit('dashboard:low_stock', product)
  })

  // Helper: emit payment received to admin dashboard
  fastify.decorate('emitDashboardPayment', (payment) => {
    io.to('admin:dashboard').emit('dashboard:payment_received', payment)
  })

  // Helper: broadcast theme update to ALL connected users
  fastify.decorate('emitThemeUpdate', (tabKey, themeId) => {
    io.to('themes:live').emit('theme:update', {
      tabKey,
      themeId,
      timestamp: new Date().toISOString(),
    })
    logger.info({ tabKey, themeId }, 'Theme update broadcasted to all users')
  })

  // ─── MULTI-VENDOR EVENT HELPERS (Task 14.2) ──────────
  // Emit shop.low_stock to shop:{shopId} room
  // Triggered when stock drops to or below threshold but remains > 0
  fastify.decorate('emitShopLowStock', (shopId, payload) => {
    if (!shopId) return
    io.to(`shop:${shopId}`).emit('shop.low_stock', {
      vendor_id: shopId,
      ...payload,
      timestamp: new Date().toISOString(),
    })
    logger.debug({ shopId, event: 'shop.low_stock' }, 'Low stock event emitted to shop room')
  })

  // Emit shop.stock_out to shop:{shopId} room
  // Triggered when stock reaches exactly 0
  fastify.decorate('emitShopStockOut', (shopId, payload) => {
    if (!shopId) return
    io.to(`shop:${shopId}`).emit('shop.stock_out', {
      vendor_id: shopId,
      ...payload,
      timestamp: new Date().toISOString(),
    })
    logger.debug({ shopId, event: 'shop.stock_out' }, 'Stock out event emitted to shop room')
  })

  // Emit order.auto_assignment_failed to hq:global room
  // Triggered when auto-assignment cannot proceed (e.g. shop missing coordinates)
  fastify.decorate('emitAutoAssignmentFailed', (payload) => {
    io.to('hq:global').emit('order.auto_assignment_failed', {
      ...payload,
      timestamp: new Date().toISOString(),
    })
    logger.info({ orderId: payload?.order_id, event: 'order.auto_assignment_failed' }, 'Auto-assignment failed event emitted to HQ')
  })

  // Emit OUT_FOR_DELIVERY events to all relevant rooms:
  //   - customer:{userId} (rider info + live coords)
  //   - shop:{shopId} (order picked up notification)
  //   - rider:{riderId} (confirmation)
  //   - hq:global (global delivery monitoring)
  fastify.decorate('emitOutForDelivery', ({ orderId, shopId, customerId, riderId, riderName, riderPhone, orderNumber }) => {
    const basePayload = {
      order_id: orderId,
      order_number: orderNumber || null,
      timestamp: new Date().toISOString(),
    }

    // Customer channel — rider details for tracking
    if (customerId) {
      io.to(`customer:${customerId}`).emit('order.out_for_delivery', {
        ...basePayload,
        rider: { id: riderId, name: riderName || null, phone: riderPhone || null },
      })
    }

    // Shop channel — order picked up
    if (shopId) {
      io.to(`shop:${shopId}`).emit('order.out_for_delivery', {
        ...basePayload,
        rider_id: riderId,
        vendor_id: shopId,
      })
    }

    // Rider channel — pickup confirmed
    if (riderId) {
      io.to(`rider:${riderId}`).emit('order.out_for_delivery', {
        ...basePayload,
        rider_id: riderId,
      })
    }

    // HQ global — delivery monitoring
    io.to('hq:global').emit('order.out_for_delivery', {
      ...basePayload,
      vendor_id: shopId || null,
      rider_id: riderId || null,
      customer_id: customerId || null,
    })

    logger.info({ orderId, shopId, riderId, event: 'order.out_for_delivery' }, 'OUT_FOR_DELIVERY events emitted to all channels')
  })

  // Cleanup on close
  fastify.addHook('onClose', () => {
    io.close()
    pubClient.disconnect()
    subClient.disconnect()
    sessionEvents.disconnect?.()
  })

  logger.info('Socket.IO initialized')
}

export default fp(socketioPlugin, {
  name: 'socketio',
})
