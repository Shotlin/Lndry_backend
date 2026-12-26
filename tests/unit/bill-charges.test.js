import { describe, expect, it } from 'vitest'
import { billCharges } from '../../src/utils/order-recalculation.js'

const sum = (fb, itemsPaise, b = billCharges(fb)) =>
  itemsPaise + fb.delivery_fee_paise + fb.platform_fee_paise + b.expressCharges.reduce((t, g) => t + g.feePaise, 0) +
  b.expressPickupFeePaise + b.billedTaxPaise - b.billedDiscountPaise

describe('every row of the customer bill', () => {
  // Order LNDR-20261224-TZTWHW: the app showed 788 + 10 + 129 but a total of 1559.40.
  const fb = {
    tax_paise: 0, discount_paise: 0, delivery_fee_paise: 12900, platform_fee_paise: 1000, express_fee_paise: 63240, original_subtotal_paise: 0,
    express_type: { id: 'p', name: 'Premium Express + Super Express', fee_paise: 63240, groups: [
      { id: 'p', name: 'Premium Express', fee_paise: 23340, percent_bps: 6000 },
      { id: 's', name: 'Super Express', fee_paise: 39900, percent_bps: 10000 },
    ] },
  }

  it('lists each express charge and adds up to the total', () => {
    expect(billCharges(fb).expressCharges).toEqual([{ name: 'Premium Express', feePaise: 23340 }, { name: 'Super Express', feePaise: 39900 }])
    expect(sum(fb, 78800)).toBe(155940)
  })

  it('keeps the 60-minute pickup apart from the washing speed', () => {
    const both = { ...fb, express_fee_paise: 63240 + 4900, express_pickup_fee_paise: 4900 }
    expect(billCharges(both).expressPickupFeePaise).toBe(4900)
    expect(sum(both, 78800)).toBe(160840)
  })

  it('shows tax and discount before a re-evaluation, and only what is still billed after it', () => {
    const booked = { delivery_fee_paise: 0, platform_fee_paise: 1000, express_fee_paise: 4900, tax_paise: 500, discount_paise: 15000 }
    expect(billCharges(booked)).toEqual({ expressCharges: [], expressPickupFeePaise: 4900, billedTaxPaise: 500, billedDiscountPaise: 15000 })
    expect(billCharges({ ...booked, original_subtotal_paise: 84000 })).toEqual({ expressCharges: [], expressPickupFeePaise: 0, billedTaxPaise: 0, billedDiscountPaise: 0 })
    expect(billCharges(null)).toMatchObject({ expressCharges: [], billedDiscountPaise: 0 })
  })
})
