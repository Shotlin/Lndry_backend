/**
 * Express types and delivery times per vendor type, and the time shown on the bill a customer
 * approves. Real app, real migrated Postgres (skipped if unreachable). Cleans up after itself.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/utils/audit-log.js', () => ({ emit: vi.fn() }))

const { pool, query } = await import('../../src/config/database.js')

let dbUp = false
try {
  await query('SELECT vendor_type_rules FROM service_speeds WHERE false')
  dbUp = true
} catch { /* skipped below */ }

const stamp = String(Date.now()).slice(-7)
const users = []
let app, vendorId, orderId, admin, owner, customer, speed, regular

const one = async (sql, params) => (await query(sql, params)).rows[0]
const user = async (n, role) => {
  const { id } = await one(`INSERT INTO users (phone, name, role) VALUES ($1, $2, $3) RETURNING id`, [`95${stamp}${n}`, `Test ${n}`, role])
  users.push(id)
  return id
}
const call = (method, url, token, payload) =>
  app.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload })
    .then((r) => ({ status: r.statusCode, body: r.json() }))
const setType = (type) => query(`UPDATE vendors SET vendor_type = $2 WHERE id = $1`, [vendorId, type])
const setRules = (id, vendorTypeRules) => call('PATCH', `/admin/service-speeds/${id}`, admin, { vendorTypeRules })
const offered = async () => (await call('GET', `/customer/service-speeds?vendor_id=${vendorId}`)).body.data.speeds
const billTimes = async () => (await call('GET', `/orders/${orderId}/reconciliation`, customer)).body.data.line_changes
  .map((l) => [l.proposed_name, l.turnaround_min_hours, l.turnaround_hours])

describe.skipIf(!dbUp)('express types per vendor type (real database)', () => {
  beforeAll(async () => {
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    await app.ready()
    const [a, o, c] = [await user(1, 'ADMIN'), await user(2, 'CUSTOMER'), await user(3, 'CUSTOMER')]
    vendorId = (await one(
      `INSERT INTO vendors (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_type, express_pickup_available)
       VALUES ($1, $2, $3, '1 Road', 'Pune', 'MH', '411001', 18.5, 73.8, 'STANDARD', true) RETURNING id`,
      [`Type Test ${stamp}`, `type-test-${stamp}`, `T${stamp}`]
    )).id
    await query(`INSERT INTO vendor_employees (vendor_id, user_id, role, is_active) VALUES ($1, $2, 'VENDOR_OWNER', true)`, [vendorId, o])
    admin = app.jwt.sign({ id: a, role: 'ADMIN' })
    owner = app.jwt.sign({ id: o, role: 'CUSTOMER', shopId: vendorId })
    customer = app.jwt.sign({ id: c, role: 'CUSTOMER' })
    speed = (await call('POST', '/admin/service-speeds', admin, {
      name: `Rush ${stamp}`, feeType: 'PERCENT', percentBps: 10000, turnaroundMinHours: 6, turnaroundHours: 8, shoeTurnaroundHours: 24,
    })).body.data.speed.id
    regular = (await offered()).find((s) => s.isDefault).id

    // A bill that was sent before this feature: its lines carry no time of their own.
    orderId = (await one(
      `INSERT INTO orders (order_number, user_id, items, subtotal, total_amount, delivery_address, vendor_id, status, booking_type, fee_breakdown)
       VALUES ($1, $2, '[]', 0, 0, '{}', $3, 'RECONCILIATION_PENDING', 'ASSISTED', '{}') RETURNING id`, [`TT${stamp}`, c, vendorId]
    )).id
    await query(
      `INSERT INTO order_reconciliations (order_id, stage, status, proposed_by, proposed_by_role, previous_subtotal_paise, proposed_subtotal_paise,
         previous_payable_amount_paise, proposed_payable_amount_paise, line_changes)
       VALUES ($1, 'VENDOR_RECEIPT', 'PENDING_CUSTOMER', $2, 'VENDOR_OWNER', 0, 0, 0, 0, $3)`,
      [orderId, o, JSON.stringify([
        { proposed_name: 'Designer Saree', service_speed_id: speed, is_express: true, is_new: true },
        { proposed_name: 'Leather Shoes', service_speed_id: speed, is_express: true, is_new: true },
        { proposed_name: 'Bootcut Jeans', service_speed_id: regular, is_express: false, is_new: true },
        { proposed_name: 'Old line', is_new: true },
      ])]
    )
  }, 60000)

  afterAll(async () => {
    if (regular) await query(`UPDATE service_speeds SET vendor_type_rules = '{}' WHERE id = $1`, [regular]).catch(() => {})
    await query(`DELETE FROM orders WHERE id = $1`, [orderId]).catch(() => {})
    await query(`DELETE FROM service_speeds WHERE id = $1`, [speed]).catch(() => {})
    await query(`DELETE FROM vendors WHERE id = $1`, [vendorId]).catch(() => {})
    for (const id of users) await query(`DELETE FROM users WHERE id = $1`, [id]).catch(() => {})
    await app?.close().catch(() => {})
    await pool.end().catch(() => {})
  })

  it('the bill to approve says how long each item takes, with shoes on their own time', async () => {
    expect(await billTimes()).toEqual([
      ['Designer Saree', 6, 8], ['Leather Shoes', null, 24], ['Bootcut Jeans', 48, 72], ['Old line', undefined, undefined],
    ])
  })

  it('a time set for one vendor type replaces the whole range, for that type only', async () => {
    expect((await setRules(speed, { STANDARD: { turnaroundHours: 12 } })).body.data.speed.vendorTypeRules).toEqual({ STANDARD: { turnaroundHours: 12 } })
    expect((await billTimes())[0]).toEqual(['Designer Saree', null, 12])
    expect((await offered()).find((s) => s.id === speed)).toMatchObject({ turnaroundMinHours: null, turnaroundHours: 12, shoeTurnaroundHours: 24 })
    await setType('EXCLUSIVE')
    expect((await billTimes())[0]).toEqual(['Designer Saree', 6, 8])
    await setType('STANDARD')
  })

  it('switched off for a type: gone for the customer and the laundry, who cannot turn it back on', async () => {
    await setRules(speed, { STANDARD: { enabled: false } })
    expect((await offered()).map((s) => s.id)).not.toContain(speed)
    expect((await call('GET', '/vendor/service-speeds', owner)).body.data.speeds.map((s) => s.id)).not.toContain(speed)
    expect((await call('PUT', `/vendor/service-speeds/${speed}`, owner, { enabled: true })).body.code).toBe('SPEED_NOT_FOUND')
    // A bill already sent still says how long it takes.
    expect((await billTimes())[0]).toEqual(['Designer Saree', 6, 8])
    await setType('PARTNER')
    expect((await offered()).map((s) => s.id)).toContain(speed)
    await setType('STANDARD')
    await setRules(speed, {})
    expect((await offered()).map((s) => s.id)).toContain(speed)
  })

  it('the normal service can be re-timed per type but never switched off', async () => {
    expect((await setRules(regular, { STANDARD: { enabled: false } })).body.code).toBe('DEFAULT_SPEED_LOCKED')
    expect((await setRules(regular, { STANDARD: { turnaroundMinHours: 72, turnaroundHours: 96 } })).status).toBe(200)
    expect((await billTimes())[2]).toEqual(['Bootcut Jeans', 72, 96])
  })

  it('refuses settings that make no sense', async () => {
    for (const rules of [null, [], { GOLD: {} }, { STANDARD: { enabled: 'no' } }, { STANDARD: { turnaroundHours: 0 } }, { STANDARD: { turnaroundMinHours: 9 } }, { STANDARD: { turnaroundMinHours: 9, turnaroundHours: 8 } }]) {
      expect((await setRules(speed, rules)).body.code).toBe('VALIDATION_ERROR')
    }
  })

  it('without a vendor nothing breaks', async () => {
    expect((await call('GET', '/customer/service-speeds')).status).toBe(200)
  })
})
