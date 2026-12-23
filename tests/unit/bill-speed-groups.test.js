import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/config/database.js', () => ({ query: vi.fn(), getClient: vi.fn() }))

import { applyExpressChoice, billedExpressFeePaise, computeFullBill, expressChoiceFromLines, expressSummary } from '../../src/utils/order-recalculation.js'

const SPEEDS = [
  { id: 'r', name: 'Regular', feePaise: 0, isDefault: true },
  { id: 'p', name: 'Premium Express', feePaise: 5900, isDefault: false },
  { id: 's', name: 'Super Express', feePaise: 12000, isDefault: false },
]
const line = (speed, quantity, extra = {}) => ({
  garmentTypeId: 'shirt', name: 'Shirt', unit: 'piece', ratePaise: 5000, baseRatePaise: 5000, quantity,
  serviceSpeedId: speed, serviceSpeedName: SPEEDS.find((s) => s.id === speed).name, isExpress: speed !== 'r', garments: [], note: null, ...extra,
})
const booked = { id: 'l1', garment_type_id: 'shirt', name: 'Shirt', unit: 'piece', rate_paise: 5000, confirmed_quantity: null, estimated_quantity: 6, total_paise: 30000 }
const fees = { subtotal_paise: 30000, delivery_fee_paise: 2900, platform_fee_paise: 500, discount_paise: 1000, tax_paise: 0 }
const run = (billLines, lines = [], fb = fees) => computeFullBill({
  orderRow: { fee_breakdown: fb, payable_amount_paise: 32400 }, lines, billLines, expressType: expressChoiceFromLines(billLines, SPEEDS),
})

describe('speed groups on one bill', () => {
  it('charges each express group once, however many garments it holds', () => {
    const out = run([line('p', 7), line('p', 2, { garmentTypeId: 'jacket' }), line('s', 1), line('r', 3)])
    expect(out.proposedPayableAmountPaise).toBe(13 * 5000 + 3400 + 5900 + 12000)
    expect(expressSummary(out.newFeeBreakdown)).toMatchObject({ express_type_name: 'Premium Express + Super Express', express_fee_paise: 17900, express_groups: [{ id: 'p' }, { id: 's' }] })
  })

  it('all regular removes the express fee chosen at checkout, but never the express pickup', () => {
    const out = run([line('r', 1)], [], { ...fees, express_type: { id: 'p', name: 'Premium Express', fee_paise: 5900 }, express_pickup_fee_paise: 4900, express_fee_paise: 10800 })
    expect(out.newFeeBreakdown.express_type).toBeUndefined()
    expect(billedExpressFeePaise(out.newFeeBreakdown)).toBe(4900)
    expect(out.proposedPayableAmountPaise).toBe(5000 + 3400 + 4900)
  })

  it('splitting booked clothes keeps the items total and the discount, and needs no photo', () => {
    const out = run([line('r', 4, { fromOrderLineId: 'l1' }), line('s', 2, { fromOrderLineId: 'l1' })], [booked])
    expect(out.itemsChanged).toBe(false)
    expect(out.proposedSubtotalPaise).toBe(30000)
    expect(out.proposedPayableAmountPaise).toBe(30000 + 3400 - 1000 + 12000)
    expect(out.lineChanges.map((c) => [c.order_line_id, c.is_new, c.proposed_quantity, c.is_express])).toEqual([['l1', false, 4, false], [null, true, 2, true]])
    // What the customer accepts is rebuilt from the order's fees and the stored choice.
    const accepted = applyExpressChoice(fees, out.expressChoice)
    expect(accepted).toMatchObject({ keeps_booked_discount: true, express_fee_paise: 12000 })
  })

  it('a garment taken off or added is a real change', () => {
    const removed = run([line('r', 1)], [booked])
    expect(removed.itemsChanged).toBe(true)
    expect(removed.lineChanges.at(-1)).toMatchObject({ order_line_id: 'l1', is_removed: true, proposed_quantity: 0, proposed_total_paise: 0 })
    expect(removed.newFeeBreakdown.keeps_booked_discount).toBeUndefined()
    expect(run([line('r', 5, { fromOrderLineId: 'l1' })], [booked]).itemsChanged).toBe(true)
  })

  it('a weighed bag keeps its exact price when untouched and splits by weight', () => {
    const bag = { id: 'b', garment_type_id: 'wash', name: 'Wash', unit: 'kg', rate_paise: 9000, confirmed_quantity: 1, estimated_quantity: 1, total_paise: 30001 }
    const kg = (speed, q) => line(speed, q, { garmentTypeId: 'wash', name: 'Wash', unit: 'kg', ratePaise: 9000, fromOrderLineId: 'b' })
    expect(run([kg('r', 3.333)], [bag])).toMatchObject({ itemsChanged: false, proposedSubtotalPaise: 30001 })
    const split = run([kg('s', 2.333), kg('r', 1)], [bag])
    expect(split.itemsChanged).toBe(false)
    expect(split.proposedSubtotalPaise).toBe(20997 + 9000)
  })
})
