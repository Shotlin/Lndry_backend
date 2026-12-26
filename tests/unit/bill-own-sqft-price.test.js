import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/config/database.js', () => ({ query: vi.fn(), getClient: vi.fn() }))

const { buildBillLine } = await import('../../src/modules/vendor-orders/vendor-orders.service.js')

const curtain = { garment_type_id: 'g', name: 'Curtain', unit: 'sqft', rate_paise: 4000 }

describe('a laundry pricing a curtain per sq ft', () => {
  it('uses the typed price', () => {
    expect(buildBillLine(curtain, { quantity: 15, rate_paise: 5500 }, [])).toMatchObject({ ratePaise: 5500, baseRatePaise: 5500 })
  })

  it('ignores it for booked clothes and for other units', () => {
    expect(buildBillLine(curtain, { quantity: 15, rate_paise: 100, from_order_line_id: 'l1' }, []).ratePaise).toBe(4000)
    expect(buildBillLine({ ...curtain, unit: 'piece' }, { quantity: 1, rate_paise: 100 }, []).ratePaise).toBe(4000)
  })

  it('refuses a price that is not a positive amount', () => {
    expect(() => buildBillLine(curtain, { quantity: 15, rate_paise: 0 }, [])).toThrow()
  })
})
