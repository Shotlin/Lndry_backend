import { describe, expect, it, vi, beforeEach } from 'vitest'

const mockQuery = vi.fn()
vi.mock('../../src/config/database.js', () => ({
  query: (...args) => mockQuery(...args),
  getClient: vi.fn(),
}))

import { applyExpressChoice, computeRecalculatedTotals } from '../../src/utils/order-recalculation.js'
import { VendorsService } from '../../src/modules/vendors/vendors.service.js'

const order = (fb = {}) => ({
  fee_breakdown: { subtotal_paise: 0, delivery_fee_paise: 2900, platform_fee_paise: 500, ...fb },
  payable_amount_paise: 3400,
})
const bill = (orderRow, expressType) => computeRecalculatedTotals({
  orderRow,
  lines: [],
  newLines: [{ garmentTypeId: 'g1', name: 'Shirt', unit: 'piece', ratePaise: 10000, quantity: 1 }],
  expressType,
})
const SUPER = { id: 's', name: 'Super Express', fee_paise: 12000, is_default: false }
const CHOSEN = { express_type: { id: 'p', name: 'Premium Express', fee_paise: 5900 }, express_fee_paise: 5900 }

describe('express choice on an Expert Check bill', () => {
  it('adds the picked type once as a flat fee', () => {
    const out = bill(order(), SUPER)
    expect(out.proposedPayableAmountPaise).toBe(10000 + 2900 + 500 + 12000)
    expect(out.newFeeBreakdown.express_type).toEqual({ id: 's', name: 'Super Express', fee_paise: 12000 })
  })

  it('Regular removes the fee the customer had chosen', () => {
    const out = bill(order(CHOSEN), { id: 'r', name: 'Regular', fee_paise: 0, is_default: true })
    expect(out.proposedPayableAmountPaise).toBe(13400)
    expect(out.newFeeBreakdown.express_type).toBeUndefined()
    expect(out.newFeeBreakdown.express_fee_paise).toBe(0)
  })

  it('keeps the checkout choice when the app sends none', () => {
    expect(bill(order(CHOSEN), null).proposedPayableAmountPaise).toBe(13400 + 5900)
  })

  it('applies the staged choice to the order the customer accepts', () => {
    expect(applyExpressChoice({ ...CHOSEN, a: 1 }, SUPER)).toEqual({ a: 1, express_type: { id: 's', name: 'Super Express', fee_paise: 12000 }, express_fee_paise: 12000 })
  })
})

describe('laundry adding its own item', () => {
  const service = (vendor) => {
    const s = new VendorsService()
    s.repo = { findByUserId: vi.fn().mockResolvedValue(vendor) }
    return s
  }
  const body = { garment_type_name: 'Sofa cover', rate_unit: 'piece', rate_paise: 25000 }

  beforeEach(() => vi.clearAllMocks())

  it('is refused until the admin allows it', async () => {
    await expect(service({ id: 'v1', can_add_garments: false }).addGarmentRate('u', 'svc', body))
      .rejects.toMatchObject({ statusCode: 403, code: 'ADD_GARMENT_NOT_ALLOWED' })
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('saves a private item without making its price a shared default', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ category_id: 'c1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'g9' }] })
      .mockResolvedValueOnce({ rows: [] })
    const out = await service({ id: 'v1', can_add_garments: true }).addGarmentRate('u', 'svc', body)
    expect(out).toEqual({ garment_type_id: 'g9', rate_paise: 25000, is_available: true })
    const insert = mockQuery.mock.calls[2]
    expect(insert[0]).toContain('created_by_vendor_id')
    expect(insert[1]).toContain('v1')
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes('default_rate_paise'))).toBe(false)
  })

  it('needs a price', async () => {
    await expect(service({ id: 'v1', can_add_garments: true }).addGarmentRate('u', 'svc', { ...body, rate_paise: 0 }))
      .rejects.toMatchObject({ statusCode: 400 })
  })
})
