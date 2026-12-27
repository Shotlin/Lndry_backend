/**
 * One vendor's own services: the admin gives a service, sets its price and delivery times, or
 * creates one only that vendor has; the vendor only switches it on or off. Real app, real
 * migrated Postgres (skipped if unreachable). Removes what it can; audit rows can keep a test vendor.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/utils/audit-log.js', () => ({ emit: vi.fn() }))
const { pool, query } = await import('../../src/config/database.js')

let dbUp = false
try {
  await query('SELECT vendor_id FROM service_speeds WHERE false')
  dbUp = true
} catch { /* skipped below */ }

const stamp = String(Date.now()).slice(-7)
const users = []
const vendors = []
const owners = []
let app, admin, customer, shared, regular, orderId, category, garment

const one = async (sql, params) => (await query(sql, params)).rows[0]
const user = async (n, role) => {
  const { id } = await one(`INSERT INTO users (phone, name, role) VALUES ($1, $2, $3) RETURNING id`, [`94${stamp}${n}`, `Own ${n}`, role])
  users.push(id)
  return id
}
const call = (method, url, token, payload) =>
  app.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload })
    .then((r) => ({ status: r.statusCode, body: r.json() }))
const forCustomer = async (v, id) => (await call('GET', `/customer/service-speeds?vendor_id=${vendors[v]}`)).body.data.speeds.find((s) => s.id === id)
const forVendor = async (v, id) => (await call('GET', '/vendor/service-speeds', owners[v])).body.data.speeds.find((s) => s.id === id)
const save = (v, id, body, token = admin) => call('PUT', `/admin/service-speeds/vendor/${vendors[v]}/${id}`, token, body)

describe.skipIf(!dbUp)('services of one vendor (real database)', () => {
  beforeAll(async () => {
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    await app.ready()
    admin = app.jwt.sign({ id: await user(0, 'ADMIN'), role: 'ADMIN' })
    const c = await user(1, 'CUSTOMER')
    customer = app.jwt.sign({ id: c, role: 'CUSTOMER' })
    for (const n of [0, 1]) {
      const o = await user(n + 2, 'CUSTOMER')
      vendors.push((await one(
        `INSERT INTO vendors (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_type, express_pickup_available)
         VALUES ($1, $2, $3, '1 Road', 'Pune', 'MH', '411001', 18.5, 73.8, 'STANDARD', false) RETURNING id`,
        [`Own ${n} ${stamp}`, `own-${n}-${stamp}`, `W${n}${stamp}`])).id)
      await query(`INSERT INTO vendor_employees (vendor_id, user_id, role, is_active) VALUES ($1, $2, 'VENDOR_OWNER', true)`, [vendors[n], o])
      owners.push(app.jwt.sign({ id: o, role: 'CUSTOMER', shopId: vendors[n] }))
    }
    shared = (await call('POST', '/admin/service-speeds', admin, {
      name: `Fast ${stamp}`, feeType: 'PERCENT', percentBps: 6000, turnaroundMinHours: 12, turnaroundHours: 24, shoeTurnaroundHours: 48,
    })).body.data.speed.id
    regular = (await one(`SELECT id FROM service_speeds WHERE is_default`)).id

    category = (await one(`INSERT INTO service_categories (name, slug, image_url) VALUES ($1, $2, 'https://res.cloudinary.com/demo/coat.jpg') RETURNING id`, [`Cat ${stamp}`, `cat-${stamp}`])).id
    garment = (await one(`INSERT INTO garment_types (name, slug, unit, category_id, is_active) VALUES ('Slipper', $1, 'piece', $2, true) RETURNING id`, [`slipper-${stamp}`, category])).id
    const vs = (await one(`INSERT INTO vendor_services (vendor_id, category_id, name, approval_status) VALUES ($1, $2, 'Cat', 'APPROVED') RETURNING id`, [vendors[0], category])).id
    await query(`INSERT INTO vendor_service_rates (vendor_service_id, garment_type_id, rate_paise, is_active) VALUES ($1, $2, 10000, true)`, [vs, garment])
    orderId = (await one(
      `INSERT INTO orders (order_number, user_id, items, subtotal, total_amount, delivery_address, vendor_id, status, booking_type, fee_breakdown)
       VALUES ($1, $2, '[]', 0, 0, '{}', $3, 'RECEIVED_AT_VENDOR', 'ASSISTED', '{}') RETURNING id`, [`OW${stamp}`, c, vendors[0]])).id
  }, 60000)

  afterAll(async () => {
    await query(`DELETE FROM orders WHERE id = $1`, [orderId]).catch(() => {})
    await query(`DELETE FROM service_speeds WHERE id = $1`, [shared]).catch(() => {})
    await query(`DELETE FROM vendor_service_rates WHERE garment_type_id = $1`, [garment]).catch(() => {})
    await query(`DELETE FROM vendor_services WHERE vendor_id = ANY($1::uuid[])`, [vendors]).catch(() => {})
    await query(`DELETE FROM vendor_employees WHERE vendor_id = ANY($1::uuid[])`, [vendors]).catch(() => {})
    for (const id of vendors) await query(`DELETE FROM vendors WHERE id = $1`, [id]).catch(() => {})
    await query(`DELETE FROM garment_types WHERE id = $1`, [garment]).catch(() => {})
    await query(`DELETE FROM service_categories WHERE id = $1`, [category]).catch(() => {})
    for (const id of users) await query(`DELETE FROM users WHERE id = $1`, [id]).catch(() => {})
    await app?.close().catch(() => {})
    await pool.end().catch(() => {})
  })

  it("the admin's price and times are for that vendor only, on the customer's screen and the bill", async () => {
    const saved = await save(0, shared, { given: true, feeType: 'PERCENT', percentBps: 8000, turnaroundMinHours: 48, turnaroundHours: 96, shoeTurnaroundHours: 120 })
    expect(saved.status).toBe(200)
    expect(saved.body.data.speed).toMatchObject({ given: true, enabled: true, onlyThisVendor: false, ownTimes: { turnaroundHours: 96, shoeTurnaroundHours: 120 }, standardTimes: { turnaroundMinHours: 12, turnaroundHours: 24 } })
    expect(await forCustomer(0, shared)).toMatchObject({ percentBps: 8000, turnaroundMinHours: 48, turnaroundHours: 96, shoeTurnaroundHours: 120 })
    expect(await forVendor(1, shared)).toMatchObject({ percentBps: 6000, turnaroundHours: 24, enabled: false })

    const bill = await call('POST', `/vendor/orders/${orderId}/reconcile`, owners[0], { full_bill: true, new_lines: [{ garment_type_id: garment, quantity: 1, service_speed_id: shared }] })
    expect(bill.status).toBe(200)
    const seen = (await call('GET', `/orders/${orderId}/reconciliation`, customer)).body.data
    // Slippers go by the shoe time.
    expect(seen.line_changes[0]).toMatchObject({ turnaround_min_hours: null, turnaround_hours: 120 })
    expect(JSON.stringify(seen)).toContain('8000')
    // No photo of its own: never the category's coat.
    expect(seen.line_changes[0].proposed_name).toBe('Slipper')
    expect(JSON.stringify(seen)).not.toContain('coat.jpg')

    // Back to the standard price and times.
    await save(0, shared, { feeType: null, turnaroundHours: null, turnaroundMinHours: null, shoeTurnaroundHours: null })
    expect(await forCustomer(0, shared)).toMatchObject({ percentBps: 6000, turnaroundMinHours: 12, turnaroundHours: 24 })
  })

  it('the vendor switches it on and off, and cannot change the price, also from an old app', async () => {
    const put = (body) => call('PUT', `/vendor/service-speeds/${shared}`, owners[0], body)
    expect((await put({ enabled: false })).body.data.speed.enabled).toBe(false)
    expect(await forCustomer(0, shared)).toBeUndefined()
    expect((await put({ enabled: true })).status).toBe(200)
    expect(await forCustomer(0, shared)).toBeDefined()
    for (const body of [{ percentBps: 100 }, { feePaise: 100 }, { feePaise: null }, { enabled: true, percentBps: 100 }]) {
      const refused = await put(body)
      expect([refused.status, refused.body.code]).toEqual([403, 'PRICE_SET_BY_ADMIN'])
    }
    expect((await forCustomer(0, shared)).percentBps).toBe(6000)
    expect((await save(0, shared, { percentBps: 1, feeType: 'PERCENT' }, owners[0])).status).toBe(403)
  })

  it('a service taken from a vendor is gone for it, and it cannot switch it back on', async () => {
    await save(0, shared, { given: false })
    expect(await forVendor(0, shared)).toBeUndefined()
    expect(await forCustomer(0, shared)).toBeUndefined()
    expect((await call('PUT', `/vendor/service-speeds/${shared}`, owners[0], { enabled: true })).body.code).toBe('SPEED_NOT_FOUND')
    const listed = (await call('GET', `/admin/service-speeds/vendor/${vendors[0]}`, admin)).body.data.speeds
    expect(listed.find((s) => s.id === shared).given).toBe(false)
    expect(await forVendor(1, shared)).toBeDefined()

    // The admin's choice for one vendor beats the rule for its type.
    await call('PATCH', `/admin/service-speeds/${shared}`, admin, { vendorTypeRules: { STANDARD: { enabled: false } } })
    await save(0, shared, { given: true })
    expect(await forCustomer(0, shared)).toBeDefined()
    expect(await forVendor(1, shared)).toBeUndefined()
  })

  it('a service made for one vendor is seen by nobody else', async () => {
    const make = (v, body) => call('POST', `/admin/service-speeds/vendor/${vendors[v]}`, admin, body)
    const body = { name: `Night ${stamp}`, feeType: 'FLAT', feePaise: 15000, turnaroundHours: 10 }
    const created = await make(0, body)
    expect(created.status).toBe(201)
    const id = created.body.data.speed.id
    expect(created.body.data.speed).toMatchObject({ onlyThisVendor: true, given: true, enabled: true })
    expect(await forCustomer(0, id)).toMatchObject({ name: `Night ${stamp}`, feePaise: 15000, turnaroundHours: 10 })
    expect(await forCustomer(1, id)).toBeUndefined()
    expect(await forVendor(1, id)).toBeUndefined()
    expect((await call('GET', '/admin/service-speeds', admin)).body.data.speeds.map((s) => s.id)).not.toContain(id)
    expect((await call('GET', '/customer/service-speeds')).body.data.speeds.map((s) => s.id)).not.toContain(id)
    expect((await save(1, id, { given: true })).body.code).toBe('SPEED_NOT_FOUND')
    expect((await call('PUT', `/vendor/service-speeds/${id}`, owners[1], { enabled: true })).body.code).toBe('SPEED_NOT_FOUND')

    expect((await make(0, body)).status).toBe(409)
    expect((await make(0, { ...body, name: `fast ${stamp}` })).status).toBe(409)
    expect((await make(1, body)).status).toBe(201)
    expect((await save(0, id, { name: `Moon ${stamp}` })).body.data.speed.name).toBe(`Moon ${stamp}`)
    expect((await save(0, shared, { name: 'x' })).body.code).toBe('SPEED_SHARED')
  })

  it('the normal service gets its own times for a vendor, never a fee or an off switch', async () => {
    expect((await save(0, regular, { turnaroundMinHours: 96, turnaroundHours: 120 })).status).toBe(200)
    expect(await forCustomer(0, regular)).toMatchObject({ turnaroundMinHours: 96, turnaroundHours: 120 })
    expect((await forCustomer(1, regular)).turnaroundHours).not.toBe(120)
    for (const body of [{ given: false }, { enabled: false }, { feeType: 'FLAT', feePaise: 100 }]) {
      expect((await save(0, regular, body)).body.code).toBe('DEFAULT_SPEED_LOCKED')
    }
  })

  it('refuses settings that make no sense', async () => {
    for (const body of [{}, { given: 'yes' }, { percentBps: 100 }, { feeType: 'PERCENT', percentBps: 60000 }, { feeType: 'FLAT' }, { turnaroundHours: 0 }, { turnaroundMinHours: 9 }, { turnaroundMinHours: 9, turnaroundHours: 8 }]) {
      expect((await save(0, shared, body)).status).toBe(400)
    }
    expect((await call('GET', `/admin/service-speeds/vendor/${regular}`, admin)).status).toBe(404)
  })
})
