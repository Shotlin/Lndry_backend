import { describe, it, expect, beforeAll } from 'vitest'

beforeAll(() => { process.env.JWT_ACCESS_SECRET = 'a'.repeat(40) })

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'

describe('tracking link token', () => {
  it('signs and verifies an order id', async () => {
    const { signTrackToken, verifyTrackToken } = await import('../../src/modules/public-tracking/track-token.js')
    const token = signTrackToken(ID)
    expect(token.length).toBeLessThan(50)
    expect(verifyTrackToken(token)).toBe(ID)
  })
  it('rejects a changed, forged or malformed token the same way', async () => {
    const { signTrackToken, verifyTrackToken } = await import('../../src/modules/public-tracking/track-token.js')
    const [id, mac] = signTrackToken(ID).split('.')
    const other = signTrackToken('1f8fad5b-d9cb-469f-a165-70867728950e').split('.')[0]
    for (const bad of [`${other}.${mac}`, `${id}.AAAAAAAAAAAAAAAA`, id, '', 'x.y', `${id}.${mac}.z`, null, undefined]) expect(verifyTrackToken(bad)).toBeNull()
  })
  it('does not verify under another secret', async () => {
    const { signTrackToken, verifyTrackToken } = await import('../../src/modules/public-tracking/track-token.js')
    const token = signTrackToken(ID)
    process.env.TRACKING_LINK_SECRET = 'b'.repeat(40)
    expect(verifyTrackToken(token)).toBeNull()
    delete process.env.TRACKING_LINK_SECRET
  })
})

describe('what a tracking link shows', () => {
  it('never includes staff, notes, address or the full phone', async () => {
    const { presentTracking } = await import('../../src/modules/public-tracking/tracking.service.js')
    const view = presentTracking({
      order_number: 'LND-1', status: 'IN_PROCESS', items: [{ name: 'Shirt', serviceName: 'Wash', qty: 2, unit: 'PIECE', ratePaise: 5000 }], total_paise: 10000, amount_paid_paise: 4000,
      order_date: '2026-12-15', expected_delivery_date: '2026-12-18', placed_at: new Date('2026-12-15T10:00:00Z'), fulfillment_mode: 'Store',
      customer_name: 'Souvik Kumar', customer_phone: '6297647532', notes: 'secret', delivery_address: '12 Home Road', cancel_reason: 'x',
      vendor_name: 'Lndry', vendor_phone: '9270265669', vendor_address: 'Viman nagar', vendor_city: 'Pune',
    }, [{ to_status: 'BOOKED', created_at: '2026-12-15T10:00:00Z', actor_name: 'Staff' }])
    const text = JSON.stringify(view)
    for (const leak of ['secret', 'Home Road', 'Staff', '6297647532', 'Kumar', 'ratePaise']) expect(text).not.toContain(leak)
    expect(view.customerName).toBe('Souvik')
    expect(view.customerPhone).toBe('XXXXXX7532')
    expect(view.balancePaise).toBe(6000)
    expect(view.events).toEqual([{ status: 'BOOKED', at: '2026-12-15T10:00:00Z' }])
  })
  it('shows nothing owed on a cancelled order', async () => {
    const { presentTracking } = await import('../../src/modules/public-tracking/tracking.service.js')
    const view = presentTracking({ order_number: 'L', status: 'CANCELLED', items: [], total_paise: 500, amount_paid_paise: 0, vendor_name: 'V' }, [])
    expect(view.balancePaise).toBe(0)
  })
})
