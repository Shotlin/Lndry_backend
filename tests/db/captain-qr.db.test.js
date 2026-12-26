import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DB_TESTS, applyTestEnv, makePool, seedUser, seedVendor, seedWallet, tokenFor, buildTestApp } from './harness.js'

// A pretend Razorpay: what was made, what was paid on it, what was given back.
const gw = { upi: true, down: false, paid: new Map(), closed: [], refunds: [], made: [], n: 0 }
const id = (p) => `${p}_${Date.now()}${++gw.n}`
const guard = () => { if (gw.down) throw new Error('gateway down') }
const client = {
  qrCode: {
    create: async (b) => { guard(); if (!gw.upi) throw { error: { description: 'not enabled' } }; const q = { id: id('qr'), image_url: 'https://rzp.io/i/x', close_by: b.close_by }; gw.made.push({ ...b, id: q.id }); return q },
    fetchAllPayments: async (ref) => { guard(); return { items: gw.paid.get(ref) || [] } },
    close: async (ref) => { gw.closed.push(ref) },
  },
  paymentLink: {
    create: async (b) => { guard(); const l = { id: id('plink'), short_url: 'https://rzp.io/rzp/abc' }; gw.made.push({ ...b, id: l.id }); return l },
    fetch: async (ref) => { guard(); return { id: ref, payments: (gw.paid.get(ref) || []).map(({ id: payment_id, ...p }) => ({ payment_id, ...p })) } },
    cancel: async (ref) => { gw.closed.push(ref) },
  },
  orders: { fetchPayments: async (ref) => { guard(); return { items: gw.paid.get(ref) || [] } } },
  payments: { refund: async (pid, b) => { gw.refunds.push({ pid, amount: b.amount }); return { id: id('rfnd') } } },
}
vi.mock('../../src/config/razorpay.js', () => ({ getRazorpay: async () => ({ client, keyId: 'rzp_test_x', keySecret: 's', webhookSecret: 'wh', mode: 'TEST' }) }))

describe.skipIf(!DB_TESTS)('captain QR (real PostgreSQL)', () => {
  let pool, app, vendor, customer, captain, other, PaymentsService, PaymentsRepository, PaymentSettlement, VendorRiderService, runReconcile

  beforeAll(async () => {
    applyTestEnv()
    pool = makePool()
    app = await buildTestApp()
    ;({ PaymentsService } = await import('../../src/modules/payments/payments.service.js'))
    ;({ PaymentsRepository } = await import('../../src/modules/payments/payments.repository.js'))
    ;({ PaymentSettlement } = await import('../../src/modules/payments/payments.settlement.js'))
    ;({ VendorRiderService } = await import('../../src/modules/vendor-rider/vendor-rider.service.js'))
    ;({ runOnce: runReconcile } = await import('../../src/workers/payment-reconcile.worker.js'))
    vendor = await seedVendor(pool, { lat: 19.9, lng: 75.3 })
    ;[customer, captain, other] = [await seedUser(pool), await seedUser(pool), await seedUser(pool)]
    for (const u of [captain, other]) await pool.query(`INSERT INTO vendor_employees (vendor_id, user_id, role, is_active) VALUES ($1, $2, 'VENDOR_RIDER', true)`, [vendor.id, u.id])
  }, 60000)
  afterAll(async () => { await setSwitch(false); await app?.close(); await pool?.end() })
  beforeEach(async () => {
    // More QRs a minute than one captain may make.
    const { redis } = await import('../../src/config/redis.js')
    const keys = await redis.keys(`*captain-qr*`)
    if (keys.length) await redis.del(...keys)
    Object.assign(gw, { upi: true, down: false, paid: new Map(), closed: [], refunds: [], made: [] })
    await setSwitch(true)
  })

  const setSwitch = (on) => pool.query(`INSERT INTO app_settings (key, value) VALUES ('captain_qr_enabled', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(on)])
  const newOrder = async ({ status = 'OUT_FOR_DELIVERY', method = 'ONLINE' } = {}) => {
    const { rows } = await pool.query(
      `INSERT INTO orders (order_number, user_id, items, subtotal, total_amount, delivery_address, vendor_id, status, payment_method, payment_status, fee_breakdown)
       VALUES ($1, $2, '[]', 1500, 1559.40, '{}', $3, $4, $5, 'PENDING', '{}') RETURNING id`, [`QR${Date.now()}${++gw.n}`.slice(-18), customer.id, vendor.id, status, method])
    const orderId = rows[0].id
    await pool.query(`INSERT INTO payments (order_id, user_id, amount, status, purpose, paid_at) VALUES ($1, $2, 50, 'PAID', 'ADVANCE', NOW())`, [orderId, customer.id])
    await pool.query(`INSERT INTO order_assignments (order_id, rider_id, employee_id, assignment_type, status) VALUES ($1, $2, $2, 'DELIVERY', 'IN_TRANSIT')`, [orderId, captain.id])
    return orderId
  }
  const call = async (method, orderId, who = captain, path = '/payment-qr') => {
    const r = await app.inject({ method, url: `/api/v1/vendor/rider/jobs/${orderId}${path}`, headers: { authorization: `Bearer ${tokenFor(who, { shopRole: 'VENDOR_RIDER', shopId: vendor.id })}` } })
    return { status: r.statusCode, ...r.json() }
  }
  const qrRow = async (orderId) => (await pool.query(`SELECT * FROM payments WHERE order_id = $1 AND razorpay_order_id ~ '^(qr|plink)_' ORDER BY created_at DESC LIMIT 1`, [orderId])).rows[0]
  const order = async (orderId) => (await pool.query(`SELECT status, payment_status FROM orders WHERE id = $1`, [orderId])).rows[0]
  const pay = (ref, amount = 150940) => { const p = { id: id('pay'), status: 'captured', method: 'upi', amount }; gw.paid.set(ref, [p]); return p }
  const again = (orderId) => pool.query(`UPDATE payments SET last_gateway_check_at = NULL WHERE order_id = $1`, [orderId])
  const settlement = () => new PaymentSettlement({ repo: new PaymentsRepository() })

  it('makes a UPI QR for exactly the balance, shows the same one again, and turns PAID by itself', async () => {
    const orderId = await newOrder()
    expect((await call('GET', orderId, captain, '')).data.payment_qr_enabled).toBe(true)
    const qr = (await call('POST', orderId)).data
    expect(qr).toMatchObject({ kind: 'UPI', amount_paise: 150940, image_url: 'https://rzp.io/i/x' })
    expect(gw.made[0]).toMatchObject({ payment_amount: 150940, fixed_amount: true, usage: 'single_use' })
    expect((await call('POST', orderId)).data.payment_id).toBe(qr.payment_id)
    expect(gw.made).toHaveLength(1)
    expect((await call('GET', orderId)).data).toEqual({ status: 'WAITING', balance_due_paise: 150940 })
    pay((await qrRow(orderId)).razorpay_order_id); await again(orderId)
    expect((await call('GET', orderId)).data).toEqual({ status: 'PAID', balance_due_paise: 0 })
    expect(await order(orderId)).toEqual({ status: 'OUT_FOR_DELIVERY', payment_status: 'PAID' })
    expect(gw.refunds).toEqual([])
    expect((await call('POST', orderId)).code).toBe('NO_BALANCE_DUE')
  })

  it('uses a Razorpay payment page when UPI QR is not switched on for the account', async () => {
    gw.upi = false
    const orderId = await newOrder()
    expect((await call('POST', orderId)).data).toMatchObject({ kind: 'LINK', data: 'https://rzp.io/rzp/abc', amount_paise: 150940 })
    expect(gw.made[0]).toMatchObject({ amount: 150940, accept_partial: false })
    expect(gw.made[0].reference_id.length).toBeLessThanOrEqual(40)
    const p = pay((await qrRow(orderId)).razorpay_order_id)
    expect((await call('GET', orderId)).data.status).toBe('PAID')
    expect((await qrRow(orderId)).razorpay_payment_id).toBe(p.id)
  })

  it('refuses the wrong captain, a finished job, an order not on its way, and a switched-off QR', async () => {
    const orderId = await newOrder()
    expect((await call('POST', orderId, other)).code).toBe('NOT_ASSIGNED')
    expect((await call('GET', orderId, other)).code).toBe('NOT_ASSIGNED')
    expect((await call('POST', await newOrder({ status: 'DELIVERY_ASSIGNED' }))).code).toBe('NOT_OUT_FOR_DELIVERY')
    await pool.query(`UPDATE order_assignments SET status = 'DELIVERED' WHERE order_id = $1`, [orderId])
    expect((await call('POST', orderId)).code).toBe('NOT_ASSIGNED')
    await setSwitch(false)
    const second = await newOrder()
    expect((await call('POST', second)).code).toBe('QR_DISABLED')
    expect((await call('GET', second, captain, '')).data.payment_qr_enabled).toBe(false)
  })

  it('switched off while a QR is on the screen: the payment still counts', async () => {
    const orderId = await newOrder()
    await call('POST', orderId)
    await setSwitch(false)
    pay((await qrRow(orderId)).razorpay_order_id)
    expect((await call('GET', orderId)).data.status).toBe('PAID')
  })

  it('paid in the app first, then the QR too: the second payment is given back, once', async () => {
    const orderId = await newOrder()
    await call('POST', orderId)
    const row = await qrRow(orderId)
    await seedWallet(pool, customer.id, 5000)
    expect((await new PaymentsService(new PaymentsRepository()).payWithWallet(customer.id, { orderId })).success).toBe(true)
    expect(gw.closed).toContain(row.razorpay_order_id)
    expect((await call('GET', orderId)).data.status).toBe('PAID')
    const late = pay(row.razorpay_order_id)
    const repo = new PaymentsRepository()
    for (let i = 0; i < 2; i++) await settlement().checkGateway(await repo.findById(row.id))
    expect(gw.refunds).toEqual([{ pid: late.id, amount: 150940 }])
    expect((await qrRow(orderId)).status).toBe('REFUNDED')
    expect(await order(orderId)).toEqual({ status: 'OUT_FOR_DELIVERY', payment_status: 'PAID' })
  })

  it('QR and app payment confirmed at the same instant: one counts, one is given back; a replay refunds nothing', async () => {
    const orderId = await newOrder()
    await call('POST', orderId)
    const repo = new PaymentsRepository()
    const a = await repo.findById((await qrRow(orderId)).id)
    const b = await repo.create({ orderId, userId: customer.id, razorpayOrderId: id('order'), amount: 1509.4, purpose: 'BALANCE' })
    pay(a.razorpayOrderId); pay(b.razorpayOrderId)
    await Promise.all([settlement().checkGateway(a), settlement().checkGateway(b)])
    const states = [(await repo.findById(a.id)).status, (await repo.findById(b.id)).status].sort()
    expect(states).toEqual(['PAID', 'REFUNDED'])
    expect(gw.refunds).toHaveLength(1)
    const winner = (await repo.findById(a.id)).status === 'PAID' ? a : b
    await settlement().checkGateway(winner); await settlement().checkGateway(winner)
    expect(gw.refunds).toHaveLength(1)
    expect((await order(orderId)).payment_status).toBe('PAID')
  })

  it('cash taken for a COD order closes its QR', async () => {
    const orderId = await newOrder({ method: 'COD' })
    await call('POST', orderId)
    expect((await call('POST', orderId, captain, '/collect-balance')).data.balance_collected_paise).toBe(150940)
    expect(gw.closed).toHaveLength(1)
    expect((await call('GET', orderId)).data.status).toBe('PAID')
  })

  it('an expired QR never cancels the delivery, and money that arrives late still counts', async () => {
    const orderId = await newOrder()
    await call('POST', orderId)
    const row = await qrRow(orderId)
    const repo = new PaymentsRepository()
    await pool.query(`UPDATE payments SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [row.id])
    gw.down = true
    expect(await settlement().expireOrExtend(await repo.findById(row.id))).toBe('SKIPPED')
    gw.down = false
    expect(await settlement().expireOrExtend(await repo.findById(row.id))).toBe('EXPIRED')
    expect(await order(orderId)).toEqual({ status: 'OUT_FOR_DELIVERY', payment_status: 'PENDING' })
    expect((await call('GET', orderId)).data.status).toBe('EXPIRED')
    pay(row.razorpay_order_id)
    await pool.query(`UPDATE payments SET created_at = NOW() - INTERVAL '5 minutes', last_gateway_check_at = NULL WHERE id = $1`, [row.id])
    await runReconcile()
    expect((await call('GET', orderId)).data.status).toBe('PAID')
  })

  it('another amount is not accepted, and a changed bill gets a new QR and closes the old one', async () => {
    const orderId = await newOrder()
    await call('POST', orderId)
    const first = await qrRow(orderId)
    pay(first.razorpay_order_id, 100)
    expect((await call('GET', orderId)).data.status).toBe('WAITING')
    gw.paid.clear()
    await pool.query(`UPDATE orders SET total_amount = 1000 WHERE id = $1`, [orderId])
    expect((await call('POST', orderId)).data.amount_paise).toBe(95000)
    expect(gw.closed).toEqual([first.razorpay_order_id])
  })

  it('a gateway that is down gives plain words, not a crash', async () => {
    const orderId = await newOrder()
    gw.down = true
    expect(await call('POST', orderId)).toMatchObject({ status: 502, code: 'QR_FAILED' })
    expect((await call('GET', orderId)).data.status).toBe('EXPIRED')
  })

  it("Razorpay's webhook settles it as well", async () => {
    const orderId = await newOrder()
    await call('POST', orderId)
    const ref = (await qrRow(orderId)).razorpay_order_id
    pay(ref)
    await new PaymentsService(new PaymentsRepository())._processWebhookEvent('qr_code.credited', { qr_code: { entity: { id: ref } } })
    expect((await order(orderId)).payment_status).toBe('PAID')
  })
})
