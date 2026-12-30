import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { io as connect } from 'socket.io-client'
import {
  DB_TESTS, applyTestEnv, makePool, seedUser, seedVendor, seedPaidDraft, seedWallet, tokenFor, buildTestApp,
} from './harness.js'

/**
 * One order through the whole laundry flow, with the customer's app connected:
 * every step must reach the app live, with the status it can then read, and the
 * customer gets the number of the captain who is on the order, and only then.
 */
describe.skipIf(!DB_TESTS)('customer order tracker (real PostgreSQL + socket)', () => {
  let app, pool, socket, vendorOrders, rider, orders
  const events = []

  beforeAll(async () => {
    applyTestEnv()
    pool = makePool()
    app = await buildTestApp()
    await app.listen({ port: 0, host: '127.0.0.1' })
    const { VendorOrdersService } = await import('../../src/modules/vendor-orders/vendor-orders.service.js')
    const { VendorRiderService } = await import('../../src/modules/vendor-rider/vendor-rider.service.js')
    const { OrdersService } = await import('../../src/modules/orders/orders.service.js')
    const { OrdersRepository } = await import('../../src/modules/orders/orders.repository.js')
    vendorOrders = new VendorOrdersService()
    rider = new VendorRiderService()
    orders = new OrdersService(new OrdersRepository())
  })
  afterAll(async () => {
    process.env.NODE_ENV = 'test'
    socket?.close()
    app?.server.closeAllConnections?.()
    await app?.close()
    await pool?.end()
  }, 30000)

  it('sends every step live, with the contact of the current captain', async () => {
    const vendor = await seedVendor(pool, { lat: 22.5726, lng: 88.3639 })
    const customer = await seedUser(pool)
    const owner = await seedUser(pool, { name: 'Owner' })
    const captain = await seedUser(pool, { name: 'Ravi Captain' })
    for (const [u, role] of [[owner, 'VENDOR_OWNER'], [captain, 'VENDOR_RIDER']]) {
      await pool.query(
        `INSERT INTO vendor_employees (vendor_id, user_id, role, is_active) VALUES ($1, $2, $3, true)`,
        [vendor.id, u.id, role]
      )
    }
    await seedWallet(pool, customer.id, 500)
    const { draftId } = await seedPaidDraft(pool, { vendor, user: customer })
    const placed = await orders.placeOrderFromDraft(customer.id, { orderDraftId: draftId, paymentMethod: 'COD' })
    const orderId = placed.order.id

    const token = tokenFor(customer)
    socket = connect(`http://127.0.0.1:${app.server.address().port}`, { auth: { token }, transports: ['websocket'] })
    await new Promise((res, rej) => { socket.on('connect', res); socket.on('connect_error', rej) })
    socket.on('order:status', (d) => events.push(d))

    // The laundry's phone listens too: its open order screen must move with every step.
    const shopSocket = connect(`http://127.0.0.1:${app.server.address().port}`, {
      auth: { token: tokenFor(owner, { shopId: vendor.id, shopRole: 'VENDOR_OWNER' }) }, transports: ['websocket'],
    })
    await new Promise((res, rej) => { shopSocket.on('connect', res); shopSocket.on('connect_error', rej) })
    const shopEvents = []
    shopSocket.on('order:status', (d) => shopEvents.push(d))

    const detail = async () => {
      const res = await app.inject({
        method: 'GET', url: `/api/v1/orders/${orderId}`, headers: { authorization: `Bearer ${token}` },
      })
      expect(res.statusCode, res.body).toBe(200)
      return res.json().data
    }
    const step = async (expected, action) => {
      events.length = 0
      await action()
      await expect.poll(() => events.at(-1)?.status, { timeout: 5000, interval: 50 }).toBe(expected)
      expect(events.at(-1).orderId).toBe(orderId)
      await expect.poll(() => shopEvents.at(-1)?.status, { timeout: 5000, interval: 50 }).toBe(expected)
      const order = await detail()
      expect(order.status).toBe(expected)
      return order
    }

    process.env.NODE_ENV = 'development' // live events are off under 'test'
    let order = await step('PICKUP_ASSIGNED', () => vendorOrders.acceptOrder(owner.id, orderId))
    expect(order.pickupCaptainName).toBe('Ravi Captain')
    expect(order.pickupCaptainContact).toBe(captain.phone)
    expect(order.pickupCaptainPhone).toBeNull() // old apps dial this from the top icon
    await step('GOING_FOR_PICKUP', () => rider.startPickup(captain.id, orderId))
    await step('PICKED_UP', () => rider._advanceOrder(orderId, captain.id, 'PICKUP_OTP_VERIFIED', 'PICKED_UP', 'PICKUP'))
    order = await step('RECEIVED_AT_VENDOR', () => vendorOrders.updateProcessingStage(owner.id, orderId, 'RECEIVED_AT_VENDOR'))
    expect(JSON.stringify(order)).not.toContain(captain.phone) // pickup is over
    await step('PROCESSING', () => vendorOrders.updateProcessingStage(owner.id, orderId, 'WASHING'))
    // The captain is booked in the same moment: the app shows this as "Quality check".
    order = await step('DELIVERY_ASSIGNED', () => vendorOrders.updateProcessingStage(owner.id, orderId, 'PACKED'))
    expect(order.deliveryCaptainName).toBe('Ravi Captain')
    expect(order.deliveryCaptainContact).toBe(captain.phone)
    expect(order.deliveryCaptainPhone).toBeNull()
    await step('OUT_FOR_DELIVERY', () => rider.startDelivery(captain.id, orderId))
    shopSocket.close()
  }, 60000)
})
