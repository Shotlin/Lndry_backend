import { query } from '../../config/database.js'
import { verifyTrackToken } from './track-token.js'

const dateOnly = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : value ? String(value).slice(0, 10) : null)
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'there'
const maskPhone = (phone) => { const d = String(phone || '').replace(/\D/g, ''); return d.length >= 4 ? `${'X'.repeat(Math.max(0, d.length - 4))}${d.slice(-4)}` : '' }

/** Everything a customer may see through a tracking link, and nothing else: no staff names, notes, address or full phone. */
export function presentTracking(row, events) {
  const items = Array.isArray(row.items) ? row.items : []
  const paid = row.amount_paid_paise ?? 0
  return {
    orderNumber: row.order_number,
    status: row.status,
    customerName: firstName(row.customer_name),
    customerPhone: maskPhone(row.customer_phone),
    placedAt: row.placed_at,
    orderDate: dateOnly(row.order_date) || dateOnly(row.placed_at),
    expectedDeliveryDate: dateOnly(row.expected_delivery_date),
    deliveryMode: row.fulfillment_mode || null,
    items: items.map((item) => ({ name: String(item.name || ''), serviceName: String(item.serviceName || ''), qty: Number(item.qty) || 0, unit: String(item.unit || '') })),
    totalPaise: row.total_paise,
    paidPaise: row.status === 'CANCELLED' ? 0 : paid,
    balancePaise: row.status === 'CANCELLED' ? 0 : Math.max(0, row.total_paise - paid),
    store: { name: row.vendor_name, phone: row.vendor_phone || null, address: [row.vendor_address, row.vendor_city].filter(Boolean).join(', ') || null },
    events: events.map((event) => ({ status: event.to_status, at: event.created_at })),
  }
}

export class PublicTrackingService {
  async byToken(token) {
    const orderId = verifyTrackToken(token)
    if (!orderId) return null
    const { rows } = await query(
      `SELECT so.order_number, so.status, so.items, so.total_paise, so.amount_paid_paise, so.order_date, so.expected_delivery_date, so.placed_at, so.fulfillment_mode,
              COALESCE(NULLIF(vcp.display_name, ''), u.name) AS customer_name, u.phone AS customer_phone,
              v.name AS vendor_name, v.phone AS vendor_phone, v.address_line1 AS vendor_address, v.city AS vendor_city
         FROM store_orders so
         JOIN users u ON u.id = so.customer_user_id
         JOIN vendors v ON v.id = so.vendor_id
         LEFT JOIN vendor_customer_profiles vcp ON vcp.vendor_id = so.vendor_id AND vcp.customer_user_id = so.customer_user_id
        WHERE so.id = $1 AND so.source <> 'DESKTOP_PUSH'`, [orderId])
    if (!rows[0]) return null
    const events = await query('SELECT to_status, created_at FROM store_order_status_events WHERE store_order_id = $1 ORDER BY created_at, id', [orderId])
    return presentTracking(rows[0], events.rows)
  }
}
