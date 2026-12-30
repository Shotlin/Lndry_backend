import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DB_TESTS, applyTestEnv, makePool, seedUser, seedVendor } from './harness.js'

/** What a vendor is owed: items + express + delivery fee, minus commission on items + express. */
describe.skipIf(!DB_TESTS)('daily settlement (real PostgreSQL)', () => {
  let pool, vendor, svc, VendorOrdersService, ShopTransactionsRepository

  const seedOrder = async (user, { subtotal, delivery, total, fb }) => pool.query(
    `INSERT INTO orders (order_number, user_id, vendor_id, status, items, subtotal, delivery_fee, total_amount, fee_breakdown, delivered_at, delivery_address)
     VALUES ($1, $2, $3, 'DELIVERED', '[]', $4, $5, $6, $7, '2026-12-24T10:00:00Z', '{}')`,
    [`T-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, user.id, vendor.id, subtotal, delivery, total, JSON.stringify(fb)]
  )

  beforeAll(async () => {
    applyTestEnv()
    pool = makePool()
    const { SettlementService } = await import('../../src/modules/shop-financials/settlement.service.js')
    ;({ VendorOrdersService } = await import('../../src/modules/vendor-orders/vendor-orders.service.js'))
    ;({ ShopTransactionsRepository } = await import('../../src/modules/shop-transactions/shop-transactions.repository.js'))
    svc = new SettlementService({ financialsService: { invalidateForShop: async () => {} } })
    vendor = await seedVendor(pool, { lat: 18.5, lng: 73.8 })
    await pool.query('UPDATE vendors SET commission_rate = 10 WHERE id = $1', [vendor.id])
    const user = await seedUser(pool)
    // The real order LNDR-20261224-TZTWHW, then one with a 60-minute pickup, which is LNDRY's.
    await seedOrder(user, { subtotal: 788, delivery: 129, total: 1559.4, fb: { express_type: { id: 'p', name: 'Premium Express + Super Express' }, express_fee_paise: 63240 } })
    await seedOrder(user, { subtotal: 100, delivery: 0, total: 159, fb: { express_fee_paise: 4900, express_pickup_fee_paise: 4900 } })
  }, 60000)
  afterAll(async () => { await pool?.end() })

  it('books exactly what the vendor app shows, and running it twice changes nothing', async () => {
    for (let run = 0; run < 2; run++) {
      const { row } = await svc.settleShopForPeriod(vendor.id, 'DAILY', '2026-12-24', '2026-12-24')
      expect(Object.fromEntries(['gross_revenue', 'platform_commission', 'delivery_costs', 'net_revenue', 'payout_amount'].map((k) => [k, Number(row[k])])))
        .toEqual({ gross_revenue: 1649.4, platform_commission: 152.04, delivery_costs: 0, net_revenue: 1497.36, payout_amount: 1497.36 })
    }
    const { rows: orders } = await pool.query(
      'SELECT o.subtotal, o.delivery_fee, o.fee_breakdown, v.commission_rate AS vendor_commission_rate FROM orders o JOIN vendors v ON v.id = o.vendor_id WHERE o.vendor_id = $1', [vendor.id])
    const app = new VendorOrdersService()
    app.feeSettingsService = { resolveForShop: async () => ({ config: { gst_enabled: false, gst_rate: 18 } }) }
    await app._attachVendorEarnings(orders, vendor.id)
    expect(orders.map((o) => o.vendor_payout_amount).sort((a, b) => a - b)).toEqual([90, 1407.36])
  })

  it('the ledger ends on the same amount, with no captain cost taken off', async () => {
    const { rows } = await pool.query('SELECT type, amount, balance_after FROM shop_transactions WHERE vendor_id = $1 ORDER BY created_at', [vendor.id])
    expect(rows.map((r) => r.type).sort()).toEqual(['DELIVERY_FEE', 'ORDER_REVENUE', 'ORDER_REVENUE', 'PLATFORM_COMMISSION', 'PLATFORM_COMMISSION'])
    expect((await new ShopTransactionsRepository().findCurrentBalance(vendor.id)).balance).toBe('1497.36')
  })
})
