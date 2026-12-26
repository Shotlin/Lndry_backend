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
  it('is the service value plus the delivery fee, because the laundry delivers with its own captain', async () => {
    const order = await earn({ subtotal: '788.00', delivery_fee: '129.00' })
    expect(order).toMatchObject({ delivery_fee: '129.00', vendor_payout_amount: 917 })
    expect((await earn({ subtotal: '788.00', delivery_fee: '0.00' })).vendor_payout_amount).toBe(788)
  })

  it('includes the express charge, but not the 60-minute pickup fee', async () => {
    const fees = { express_type: { id: 's', name: 'Premium Express + Super Express' }, express_fee_paise: 63240 + 4900, express_pickup_fee_paise: 4900, delivery_fee_paise: 12900 }
    for (const fee_breakdown of [fees, JSON.stringify(fees)]) {
      expect(await earn({ subtotal: '788.00', delivery_fee: '129.00', fee_breakdown })).toMatchObject({ vendor_express_amount: 632.4, vendor_payout_amount: 1549.4 })
    }
    expect((await earn({ subtotal: 100, fee_breakdown: { express_fee_paise: 4900, express_pickup_fee_paise: 4900 } })).vendor_payout_amount).toBe(100)
  })

  it('takes off the commission rate settlement books for this vendor, even with the reference fee switched off', async () => {
    const config = { vendor_commission_enabled: false, vendor_commission_type: 'PERCENT', vendor_commission_value: 25 }
    const fee_breakdown = { express_type: { id: 's', name: 'Premium Express + Super Express' }, express_fee_paise: 63240 }
    expect(await earn({ subtotal: '788.00', delivery_fee: '129.00', fee_breakdown, vendor_commission_rate: '10.00' }, config)).toMatchObject({
      vendor_commission_enabled: true, vendor_commission_type: 'PERCENT', vendor_commission_rate: 10,
      vendor_commission_amount: 142.04, vendor_express_amount: 632.4, vendor_payout_amount: 1407.36,
    })
    expect(await earn({ subtotal: '788.00', vendor_commission_rate: '0.00' }, config)).toMatchObject({ vendor_commission_enabled: false, vendor_payout_amount: 788 })
  })

  it('also takes off GST on the commission when it is on, and works for a list', async () => {
    const config = { gst_enabled: true, gst_rate: 18 }
    const list = await earn([{ subtotal: 1000, delivery_fee: 129, vendor_commission_rate: 10 }, { subtotal: 0, vendor_commission_rate: 10 }], config)
    expect(list.map((o) => o.vendor_payout_amount)).toEqual([1011, 0])
  })
})
