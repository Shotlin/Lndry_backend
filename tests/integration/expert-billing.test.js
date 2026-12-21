/**
 * Expert Check billing with service speeds, through the real app and a real migrated Postgres
 * (skipped if unreachable). Everything created here is removed in afterAll.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/utils/audit-log.js', () => ({ emit: vi.fn() }))

const { pool, query } = await import('../../src/config/database.js')

let dbUp = false
try {
  await query('SELECT base_rate_paise FROM order_lines WHERE false')
  dbUp = true
} catch { /* skipped below */ }

const stamp = String(Date.now()).slice(-7)
const made = { users: [], vendors: [], speeds: [], orders: [] }
let app, vendorId, customer, owner, admin, tokens, premium, regular, wash, shoes

const one = async (sql, params) => (await query(sql, params)).rows[0]
const user = async (n, role) => {
  const row = await one(`INSERT INTO users (phone, name, role) VALUES ($1, $2, $3) RETURNING id`, [`96${stamp}${n}`, `Test ${n}`, role])
  made.users.push(row.id)
  return row.id
}
const call = (method, url, token, payload) =>
  app.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload })
    .then((r) => ({ status: r.statusCode, body: r.json() }))

async function newOrder() {
  const row = await one(
    `INSERT INTO orders (order_number, user_id, items, subtotal, total_amount, delivery_address, vendor_id, status, booking_type, fee_breakdown)
     VALUES ($1, $2, '[]', 0, 0, '{}', $3, 'RECEIVED_AT_VENDOR', 'ASSISTED', '{"delivery_fee_paise":2900,"platform_fee_paise":500}') RETURNING id`,
    [`T${stamp}${made.orders.length}`, customer, vendorId]
  )
  made.orders.push(row.id)
  return row.id
}

const bill = () => ({
  new_lines: [
    { garment_type_id: wash, quantity: 4, garments: [{ name: 'Shirt', count: 2 }, { name: 'Pant', count: 1 }, { name: 'Shirt', count: 1 }] },
    { garment_type_id: shoes, quantity: 1, service_speed_id: premium, note: 'Scuff on left toe' },
    { garment_type_id: shoes, quantity: 2, service_speed_id: regular },
  ],
})

describe.skipIf(!dbUp)('Expert Check billing with service speeds (real database)', () => {
  beforeAll(async () => {
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    await app.ready()

    owner = await user(1, 'CUSTOMER')
    customer = await user(2, 'CUSTOMER')
    admin = await user(3, 'ADMIN')
    vendorId = (await one(
      `INSERT INTO vendors (name, slug, branch_code, address_line1, city, state, pincode, lat, lng)
       VALUES ($1, $2, $3, '1 Road', 'Pune', 'MH', '411001', 18.5, 73.8) RETURNING id`,
      [`Bill Test ${stamp}`, `bill-test-${stamp}`, `B${stamp}`]
    )).id
    made.vendors.push(vendorId)
    await query(`INSERT INTO vendor_employees (vendor_id, user_id, role, is_active) VALUES ($1, $2, 'VENDOR_OWNER', true)`, [vendorId, owner])

    const addRate = async (garment, ratePaise) => {
      const g = await one(`SELECT g.id, g.category_id, c.name FROM garment_types g JOIN service_categories c ON c.id = g.category_id WHERE g.name = $1 AND g.is_active ORDER BY g.created_at LIMIT 1`, [garment])
      const vs = await one(
        `INSERT INTO vendor_services (vendor_id, category_id, name, price, status, approval_status) VALUES ($1, $2, $3, 100, 'PUBLISHED', 'APPROVED')
         ON CONFLICT (vendor_id, category_id) DO UPDATE SET status = 'PUBLISHED' RETURNING id`,
        [vendorId, g.category_id, g.name]
      )
      await query(`INSERT INTO vendor_service_rates (vendor_service_id, garment_type_id, rate_paise, is_active) VALUES ($1, $2, $3, true)`, [vs.id, g.id, ratePaise])
      return g.id
    }
    wash = await addRate('Wash & Steam Iron', 12000)
    shoes = await addRate('Leather Shoes', 42900)

    tokens = {
      owner: app.jwt.sign({ id: owner, role: 'CUSTOMER', shopId: vendorId }),
      customer: app.jwt.sign({ id: customer, role: 'CUSTOMER' }),
      admin: app.jwt.sign({ id: admin, role: 'ADMIN' }),
    }
    const speeds = (await call('GET', '/customer/service-speeds')).body.data.speeds
    premium = speeds.find((s) => s.name === 'Premium Express').id
    regular = speeds.find((s) => s.isDefault).id
  }, 60000)

  afterAll(async () => {
    for (const id of made.orders) await query(`DELETE FROM orders WHERE id = $1`, [id]).catch(() => {})
    for (const id of made.speeds) await query(`DELETE FROM service_speeds WHERE id = $1`, [id]).catch(() => {})
    for (const id of made.vendors) await query(`DELETE FROM vendors WHERE id = $1`, [id]).catch(() => {})
    for (const id of made.users) await query(`DELETE FROM users WHERE id = $1`, [id]).catch(() => {})
    await app?.close().catch(() => {})
    await pool.end().catch(() => {})
  })

  it('a speed the admin creates shows to the laundry and the customer; only admins can create', async () => {
    const body = { name: `Super Express ${stamp}`, surchargeBps: 10000, turnaroundHours: 8, appliesToWeight: false }
    expect((await call('POST', '/admin/service-speeds', tokens.owner, body)).status).toBe(403)
    const created = await call('POST', '/admin/service-speeds', tokens.admin, body)
    expect(created.status).toBe(201)
    made.speeds.push(created.body.data.speed.id)

    const forShop = (await call('GET', '/vendor/service-speeds', tokens.owner)).body.data.speeds
    expect(forShop.find((s) => s.id === made.speeds[0])).toMatchObject({ surchargeBps: 10000, enabled: true })
    const forCustomer = (await call('GET', `/customer/service-speeds?vendor_id=${vendorId}`)).body.data.speeds
    expect(forCustomer.map((s) => s.id)).toContain(made.speeds[0])

    // Weight items cannot use a piece-only speed.
    const orderId = await newOrder()
    const refused = await call('POST', `/vendor/orders/${orderId}/reconcile/preview`, tokens.owner,
      { new_lines: [{ garment_type_id: wash, quantity: 1, service_speed_id: made.speeds[0] }] })
    expect(refused.body.code).toBe('SPEED_NOT_AVAILABLE')
  })

  it('preview prices on the server and writes nothing; sending and approving saves speed, weight and garments', async () => {
    const orderId = await newOrder()
    // 4 kg x 120 = 480; premium shoes 429 x 1.6 = 686.40; regular shoes 2 x 429 = 858 → 2,024.40 + 34 fees
    const preview = await call('POST', `/vendor/orders/${orderId}/reconcile/preview`, tokens.owner, bill())
    expect(preview.status).toBe(200)
    expect(preview.body.data.line_changes.map((l) => l.proposed_total_paise)).toEqual([48000, 68640, 85800])
    expect(preview.body.data.proposed_payable_amount_paise).toBe(202440 + 3400)
    expect((await one(`SELECT status FROM orders WHERE id = $1`, [orderId])).status).toBe('RECEIVED_AT_VENDOR')
    expect((await query(`SELECT 1 FROM order_reconciliations WHERE order_id = $1`, [orderId])).rows).toHaveLength(0)

    const sent = await call('POST', `/vendor/orders/${orderId}/reconcile`, tokens.owner, bill())
    expect(sent.status).toBe(200)
    expect(sent.body.data.proposed_payable_amount_paise).toBe(205840)

    // The admin changes the price after the bill was sent: the customer still pays what they saw.
    await call('PATCH', `/admin/service-speeds/${premium}`, tokens.admin, { surchargeBps: 7000 })
    const accepted = await call('POST', `/orders/${orderId}/reconciliation/accept`, tokens.customer)
    await call('PATCH', `/admin/service-speeds/${premium}`, tokens.admin, { surchargeBps: 6000 })
    expect(accepted.status).toBe(200)

    const { rows } = await query(`SELECT * FROM order_lines WHERE order_id = $1 ORDER BY total_paise`, [orderId])
    expect(rows).toHaveLength(3)
    const [kg, express, plain] = rows
    expect(kg).toMatchObject({ total_paise: 48000, rate_paise: 12000, service_speed_name: 'Regular', measured_quantity: '4.000',
      garment_breakdown: [{ name: 'Shirt', count: 3 }, { name: 'Pant', count: 1 }] })
    expect(express).toMatchObject({ total_paise: 68640, rate_paise: 68640, base_rate_paise: 42900, speed_surcharge_bps: 6000, note: 'Scuff on left toe' })
    expect(plain).toMatchObject({ total_paise: 85800, confirmed_quantity: 2, speed_surcharge_bps: 0 })
    expect((await one(`SELECT payable_amount_paise FROM orders WHERE id = $1`, [orderId])).payable_amount_paise).toBe(205840)

    const seen = await call('GET', `/orders/${orderId}`, tokens.customer)
    expect(seen.status).toBe(200)
    // The order's own items (not the approval record) carry the bill details.
    const items = (seen.body.data.order || seen.body.data).items
    expect(items.find((i) => i.speed_surcharge_bps === 6000)).toMatchObject({ service_speed_name: 'Premium Express', note: 'Scuff on left toe' })
    expect(items.find((i) => i.garment_breakdown)).toMatchObject({ measured_quantity: 4, garment_breakdown: [{ name: 'Shirt', count: 3 }, { name: 'Pant', count: 1 }] })
  })

  it("the laundry's own percentage wins, and a speed it switched off is refused", async () => {
    const orderId = await newOrder()
    const line = { new_lines: [{ garment_type_id: shoes, quantity: 1, service_speed_id: premium }] }
    const url = `/vendor/orders/${orderId}/reconcile/preview`

    await call('PUT', `/vendor/service-speeds/${premium}`, tokens.owner, { surchargeBps: 5000 })
    expect((await call('POST', url, tokens.owner, line)).body.data.proposed_subtotal_paise).toBe(64350)

    await call('PUT', `/vendor/service-speeds/${premium}`, tokens.owner, { enabled: false })
    expect((await call('POST', url, tokens.owner, line)).body.code).toBe('SPEED_NOT_AVAILABLE')
    const offered = (await call('GET', `/customer/service-speeds?vendor_id=${vendorId}`)).body.data.speeds
    expect(offered.map((s) => s.id)).not.toContain(premium)

    // Back to the admin's percentage.
    await call('PUT', `/vendor/service-speeds/${premium}`, tokens.owner, { enabled: true, surchargeBps: null })
    expect((await call('POST', url, tokens.owner, line)).body.data.proposed_subtotal_paise).toBe(68640)
  })

  it('the normal speed cannot be priced, switched off or switched off by a laundry', async () => {
    expect((await call('PATCH', `/admin/service-speeds/${regular}`, tokens.admin, { surchargeBps: 500 })).body.code).toBe('DEFAULT_SPEED_LOCKED')
    expect((await call('DELETE', `/admin/service-speeds/${regular}`, tokens.admin)).body.code).toBe('DEFAULT_SPEED_LOCKED')
    expect((await call('PUT', `/vendor/service-speeds/${regular}`, tokens.owner, { enabled: false })).body.code).toBe('DEFAULT_SPEED_LOCKED')
  })
})
