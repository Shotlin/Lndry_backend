import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/config/database.js', () => ({ query: vi.fn(), getClient: vi.fn() }))

import { VendorOrdersService } from '../../src/modules/vendor-orders/vendor-orders.service.js'

const earn = async (order, config = {}) => {
  const service = new VendorOrdersService()
  service.feeSettingsService = { resolveForShop: async () => ({ config }) }
  await service._attachVendorEarnings(order, 'v1')
  return order
}

describe('what a vendor receives for an order', () => {
  it('is the service value: the delivery fee is LNDRY\'s and never reaches the vendor app', async () => {
    const order = await earn({ subtotal: '788.00', delivery_fee: '129.00' })
    expect(order.vendor_payout_amount).toBe(788)
    expect(order).not.toHaveProperty('delivery_fee')
  })

  it('includes the express charge, but not the 60-minute pickup fee', async () => {
    const fees = { express_type: { id: 's', name: 'Premium Express + Super Express' }, express_fee_paise: 63240 + 4900, express_pickup_fee_paise: 4900, delivery_fee_paise: 12900 }
    for (const fee_breakdown of [fees, JSON.stringify(fees)]) {
      expect(await earn({ subtotal: '788.00', delivery_fee: '129.00', fee_breakdown })).toMatchObject({ vendor_express_amount: 632.4, vendor_payout_amount: 1420.4 })
    }
    expect((await earn({ subtotal: 100, fee_breakdown: { express_fee_paise: 4900, express_pickup_fee_paise: 4900 } })).vendor_payout_amount).toBe(100)
  })

  it('still takes off commission and GST on it, and works for a list', async () => {
    const config = { vendor_commission_enabled: true, vendor_commission_type: 'PERCENT', vendor_commission_value: 10, gst_enabled: true, gst_rate: 18 }
    const list = await earn([{ subtotal: 1000, delivery_fee: 129 }, { subtotal: 0 }], config)
    expect(list.map((o) => o.vendor_payout_amount)).toEqual([882, 0])
  })
})
