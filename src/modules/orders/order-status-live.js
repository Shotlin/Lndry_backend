import { logger } from '../../config/logger.js'

/** How long to wait for the surrounding transaction to commit (each step in ms). */
const COMMIT_CHECK_DELAYS = [150, 400, 1000, 2500]

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Tell the open apps (customer, laundry, admin) that an order moved to a new status.
 *
 * The status event is recorded inside a transaction, so telling the app at that
 * moment would make it fetch the OLD status. We therefore wait until the event
 * row is visible from outside the transaction. A rolled-back change never
 * becomes visible, so nothing is sent for it.
 *
 * Returns true when the event was sent.
 */
export async function emitOrderStatusLive({ orderId, eventId }, { query, io, delays = COMMIT_CHECK_DELAYS }) {
  if (!io || !eventId) return false
  for (const ms of delays) {
    await wait(ms)
    const { rows } = await query(
      `SELECT o.user_id, o.vendor_id, o.status
         FROM order_events e
         JOIN orders o ON o.id = e.order_id
        WHERE e.id = $1`,
      [eventId]
    )
    if (!rows[0]) continue
    const { user_id: userId, vendor_id: vendorId, status } = rows[0]
    const data = { orderId, status, timestamp: new Date().toISOString() }
    // One emit to all rooms: a socket that is in two of them gets it once.
    let target = io.to(`order:${orderId}`).to('admin:dashboard')
    if (userId) target = target.to(`user:${userId}`)
    // The laundry's open order screen must move when the customer acts.
    if (vendorId) target = target.to(`shop:${vendorId}`)
    target.emit('order:status', data)
    return true
  }
  return false
}

/** Fire and forget: can never fail or slow down the status change itself. */
export function scheduleOrderStatusLive(orderId, eventId) {
  if (process.env.NODE_ENV === 'test' || !eventId) return
  setImmediate(async () => {
    try {
      const [{ getSocketIo }, { query }] = await Promise.all([
        import('../../plugins/socketio.plugin.js'),
        import('../../config/database.js'),
      ])
      // The worker has no socket server; the app's own refresh covers that case.
      await emitOrderStatusLive({ orderId, eventId }, { query, io: getSocketIo() })
    } catch (err) {
      logger.warn({ err: err.message, orderId }, 'Live order status emit failed (non-critical)')
    }
  })
}
