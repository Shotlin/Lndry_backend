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

  it('still takes off commission and GST on it, and works for a list', async () => {
    const config = { vendor_commission_enabled: true, vendor_commission_type: 'PERCENT', vendor_commission_value: 10, gst_enabled: true, gst_rate: 18 }
    const list = await earn([{ subtotal: 1000, delivery_fee: 129 }, { subtotal: 0 }], config)
    expect(list.map((o) => o.vendor_payout_amount)).toEqual([882, 0])
  })
})
