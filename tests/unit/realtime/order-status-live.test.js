import { describe, it, expect, vi } from 'vitest'
import { emitOrderStatusLive } from '../../../src/modules/orders/order-status-live.js'

function fakeIo() {
  const sent = []
  const io = {
    to(room) {
      const rooms = [room]
      const chain = {
        to(r) { rooms.push(r); return chain },
        emit(event, data) { sent.push({ rooms, event, data }) },
      }
      return chain
    },
  }
  return { io, sent }
}
const args = { orderId: 'o1', eventId: 'e1' }
const delays = [1, 1, 1]

describe('live order status for the customer app', () => {
  it('waits until the change is committed, then sends the current status once', async () => {
    const { io, sent } = fakeIo()
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [] }) // still inside the transaction
      .mockImplementationOnce(async () => {
        expect(sent).toHaveLength(0)
        return { rows: [{ user_id: 'u1', status: 'PROCESSING' }] }
      })
    expect(await emitOrderStatusLive(args, { query, io, delays })).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ event: 'order:status', data: { orderId: 'o1', status: 'PROCESSING' } })
    expect(sent[0].rooms).toEqual(['order:o1', 'admin:dashboard', 'user:u1'])
  })

  it('sends nothing for a rolled-back change', async () => {
    const { io, sent } = fakeIo()
    const query = vi.fn(async () => ({ rows: [] }))
    expect(await emitOrderStatusLive(args, { query, io, delays })).toBe(false)
    expect(sent).toHaveLength(0)
    expect(query).toHaveBeenCalledTimes(3)
  })

  it('does nothing in a process without a socket server (the worker)', async () => {
    const query = vi.fn()
    expect(await emitOrderStatusLive(args, { query, io: null, delays })).toBe(false)
    expect(query).not.toHaveBeenCalled()
  })
})
