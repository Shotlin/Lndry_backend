import { randomUUID } from 'node:crypto'
import { signTrackToken } from '../public-tracking/track-token.js'
import { query, getClient } from '../../config/database.js'
import { emit as emitAudit } from '../../utils/audit-log.js'
import { VendorAdjustmentRulesRepository } from '../vendor-adjustment-rules/vendor-adjustment-rules.repository.js'
import { amountForRule } from '../vendor-adjustment-rules/vendor-adjustment-rules.service.js'
import { VendorCustomerLedgerService } from '../vendor-customer-ledger/vendor-customer-ledger.service.js'
import { VendorCashShiftsRepository } from '../vendor-cash-shifts/vendor-cash-shifts.repository.js'
import { VendorProductionTasksService } from '../vendor-production-tasks/vendor-production-tasks.service.js'
import { VendorPosCatalogueService } from '../vendor-pos-catalogue/vendor-pos-catalogue.service.js'
import { scheduleInvoiceForDeliveredOrder } from '../invoices/invoice-jobs.js'
import { VendorGarmentUnitsRepository } from '../vendor-garment-units/vendor-garment-units.repository.js'
import { VendorLaundryContainersRepository } from '../vendor-laundry-containers/vendor-laundry-containers.repository.js'
import { logger } from '../../config/logger.js'
import { HOME_TILE_CONDITIONS, serverToday } from '../vendor-pos-dashboard/home-tile-filters.js'
import { WalletRedemptionService } from '../wallet-redemption/wallet-redemption.service.js'
import { getVendorCapabilities, WALLET_RESTRICTED_MESSAGE, TIER_RESTRICTED } from '../vendors/vendor-tier.js'

const PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'BANK', 'WALLET']
const PIECE_UNITS = new Set(['piece', 'pc', 'pcs', 'pair'])
// Garment states that can still be walked forward to ASSEMBLY. (MISSING is deliberately not among them.)
const ADVANCEABLE_UNIT_STATES = ['INTAKE', 'SORTED', 'PROCESSING', 'QC', 'REWASH']
const STATES = ['BOOKED', 'PICKED_UP', 'IN_PROCESS', 'READY', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']
const NEXT_STATES = {
  BOOKED: ['PICKED_UP', 'IN_PROCESS', 'CANCELLED'],
  PICKED_UP: ['IN_PROCESS', 'CANCELLED'],
  IN_PROCESS: ['READY', 'CANCELLED'],
  READY: ['OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'],
  OUT_FOR_DELIVERY: ['DELIVERED', 'READY'],
  DELIVERED: [],
  CANCELLED: [],
}
// A garment must be at assembly (or beyond) before the order can be called ready.

// pg returns DATE columns as Date objects at local midnight — format them without shifting the day.
export const dateOnly = (value) => {
  if (!value) return null
  if (value instanceof Date) return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
  return String(value).slice(0, 10)
}
export const DELIVERY_MODES = ['WALK_IN', 'HOME_DELIVERY', 'PICKUP']
// undefined/null -> not provided; otherwise a valid mode or the string 'INVALID'.
const parseDeliveryMode = (value) => {
  if (value === undefined || value === null || value === '') return null
  const mode = String(value).toUpperCase().replace(/[\s-]+/g, '_')
  return DELIVERY_MODES.includes(mode) ? mode : 'INVALID'
}
// undefined/null -> not provided; a real boolean otherwise; anything else is invalid.
const parseFlag = (value) => (value === undefined || value === null ? null : typeof value === 'boolean' ? value : 'INVALID')
const digits = (value) => String(value ?? '').replace(/\D/g, '')
const tag = (prefix) => `${prefix}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`
const referralCode = () => Array.from({ length: 8 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[Math.floor(Math.random() * 36)]).join('')
const fail = (message, code = 'VALIDATION_ERROR', status = 400) => ({ success: false, message, code, status })
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BAD_CUSTOMER = 'Choose a valid customer.'
// Shortest legal sequence of states from `from` to `to` (excluding `from`), or null.
function statePath(transitions, from, to) {
  if (from === to) return []
  const seen = new Set([from])
  const queue = [[from]]
  while (queue.length) {
    const path = queue.shift()
    for (const next of transitions[path[path.length - 1]] || []) {
      if (seen.has(next)) continue
      if (next === to) return [...path.slice(1), next]
      seen.add(next)
      queue.push([...path, next])
    }
  }
  return null
}
// 10 -> "10", 7.5 -> "7.5", 2.333 -> "2.33"
const percentText = (percent) => String(Number(Number(percent).toFixed(2)))

export function paymentStatus(totalPaise, paidPaise) {
  if (paidPaise <= 0) return 'UNPAID'
  return paidPaise >= totalPaise ? 'PAID' : 'PART_PAID'
}

const ORDER_SELECT = `
  so.id, so.vendor_id, so.customer_user_id, so.pos_order_id, so.order_number, so.items,
  so.subtotal_paise, so.discount_paise, so.charges_paise, so.tax_paise, so.tax_rate_bps, so.total_paise,
  so.payment_method, so.amount_paid_paise, so.payment_reference, so.wallet_amount_paise, so.wallet_redemption_request_id,
  so.status, so.version, so.source, so.order_date, so.expected_delivery_date, so.fulfillment_mode, so.delivery_mode, so.is_express,
  so.delivery_address, so.service_zone, so.notes, so.photo_path, so.cancel_reason, so.cash_shift_id,
  so.pickup_rider_employee_id, so.delivery_rider_employee_id, so.placed_at, so.updated_at, so.price_breakdown,
  COALESCE(NULLIF(vcp.display_name, ''), u.name) AS customer_name, u.phone AS customer_phone,
  pr.name AS pickup_rider_name, pru.phone AS pickup_rider_phone,
  dr.name AS delivery_rider_name, dru.phone AS delivery_rider_phone`

const ORDER_FROM = `
  FROM store_orders so
  JOIN users u ON u.id = so.customer_user_id
  LEFT JOIN vendor_customer_profiles vcp ON vcp.vendor_id = so.vendor_id AND vcp.customer_user_id = so.customer_user_id
  LEFT JOIN vendor_employees pe ON pe.id = so.pickup_rider_employee_id
  LEFT JOIN users pr ON pr.id = pe.user_id
  LEFT JOIN users pru ON pru.id = pe.user_id
  LEFT JOIN vendor_employees de ON de.id = so.delivery_rider_employee_id
  LEFT JOIN users dr ON dr.id = de.user_id
  LEFT JOIN users dru ON dru.id = de.user_id`

function presentOrder(row) {
  const paid = row.amount_paid_paise ?? 0
  return {
    id: row.id,
    trackToken: signTrackToken(row.id),
    orderNumber: row.order_number,
    customer: { id: row.customer_user_id, name: row.customer_name || '', phone: row.customer_phone || '' },
    items: row.items || [],
    subtotalPaise: row.subtotal_paise,
    chargesPaise: row.charges_paise,
    discountsPaise: row.discount_paise,
    taxRateBps: row.tax_rate_bps,
    taxPaise: row.tax_paise,
    totalPaise: row.total_paise,
    priceBreakdown: row.price_breakdown || null,
    paymentMode: row.payment_method,
    amountPaidPaise: paid,
    paymentStatus: paymentStatus(row.total_paise, paid),
    paymentReference: row.payment_reference,
    walletAmountPaise: row.wallet_amount_paise,
    status: row.status,
    version: row.version,
    source: row.source,
    orderDate: dateOnly(row.order_date) || dateOnly(row.placed_at),
    expectedDeliveryDate: dateOnly(row.expected_delivery_date),
    fulfillmentMode: row.fulfillment_mode,
    deliveryMode: row.delivery_mode,
    isExpress: row.is_express === true,
    deliveryAddress: row.delivery_address,
    serviceZone: row.service_zone,
    notes: row.notes,
    photoPath: row.photo_path,
    cancelReason: row.cancel_reason,
    pickupRider: row.pickup_rider_employee_id ? { id: row.pickup_rider_employee_id, name: row.pickup_rider_name || 'Captain', phone: row.pickup_rider_phone || '' } : null,
    deliveryRider: row.delivery_rider_employee_id ? { id: row.delivery_rider_employee_id, name: row.delivery_rider_name || 'Captain', phone: row.delivery_rider_phone || '' } : null,
    placedAt: row.placed_at,
    updatedAt: row.updated_at,
  }
}

/**
 * Counter orders: walk-in / drop-off work orders booked by the vendor at the
 * counter. They live in store_orders (see migrations 111 and 130) — not in the
 * pickup-delivery orders table — and carry the full counter lifecycle:
 * garment tags, payments, rider hand-off, ready/deliver.
 */
export class VendorCounterOrdersService {
  constructor(
    adjustmentRulesRepo = new VendorAdjustmentRulesRepository(),
    ledger = new VendorCustomerLedgerService(),
    cashShifts = new VendorCashShiftsRepository(),
    productionTasks = new VendorProductionTasksService(),
    posCatalogue = new VendorPosCatalogueService(),
    garmentUnitsRepo = new VendorGarmentUnitsRepository(),
    containersRepo = new VendorLaundryContainersRepository(),
    walletRedemption = new WalletRedemptionService()
  ) {
    this.walletRedemption = walletRedemption
    this.garmentUnitsRepo = garmentUnitsRepo
    this.containersRepo = containersRepo
    this.adjustmentRules = adjustmentRulesRepo
    this.ledger = ledger
    this.cashShifts = cashShifts
    this.productionTasks = productionTasks
    this.posCatalogue = posCatalogue
  }

  /** What this vendor's counter may do with the LNDRY ecosystem, from its CURRENT type. */
  async access(vendorId) {
    return getVendorCapabilities(vendorId)
  }

  // ── Customers ────────────────────────────────────────────────────────────

  /** People this vendor has dealt with, optionally narrowed by name/phone. */
  async listCustomers(vendorId, search = '') {
    const needle = String(search || '').trim().toLowerCase()
    const phoneDigits = digits(search)
    const { rows } = await query(
      `WITH known AS (
         SELECT customer_user_id AS user_id, MAX(placed_at) AS last_at, COUNT(*)::int AS orders, COALESCE(SUM(total_paise), 0)::bigint AS spent
         FROM store_orders WHERE vendor_id = $1 AND status <> 'CANCELLED' GROUP BY customer_user_id
         UNION ALL
         SELECT user_id, MAX(created_at), COUNT(*)::int, 0::bigint FROM orders WHERE vendor_id = $1 GROUP BY user_id
       ), merged AS (
         SELECT user_id, MAX(last_at) AS last_at, SUM(orders)::int AS orders, SUM(spent)::bigint AS spent FROM known GROUP BY user_id
       )
       SELECT u.id, COALESCE(vp.display_name, u.name) AS name, u.phone, m.last_at, m.orders, m.spent
       FROM merged m JOIN users u ON u.id = m.user_id
       LEFT JOIN vendor_customer_profiles vp ON vp.vendor_id = $1 AND vp.customer_user_id = u.id
       WHERE ($2 = '' OR lower(COALESCE(vp.display_name, u.name, '')) LIKE '%' || $2 || '%' OR ($3 <> '' AND regexp_replace(COALESCE(u.phone, ''), '\\D', '', 'g') LIKE '%' || $3 || '%'))
       ORDER BY m.last_at DESC NULLS LAST
       LIMIT 200`,
      [vendorId, needle, phoneDigits.length >= 2 ? phoneDigits : '']
    )
    return rows.map((r) => ({ id: r.id, name: r.name || '', phone: r.phone || '', lastOrderAt: r.last_at, orderCount: r.orders, spentPaise: Number(r.spent) }))
  }

  /**
   * Find the account for a phone or create it (name + phone only, no password —
   * this backend authenticates by OTP alone, so if the person later signs up
   * with the same phone they simply land on this row and their history is there).
   */
  async findOrCreateCustomer(vendorId, actor, input) {
    const result = await this._findOrCreateCustomer(vendorId, actor, input)
    if (result.success && result.customer?.id) {
      // Remember this person in the vendor's own customer space (details the counter adds later live there).
      // Best-effort: a hiccup here must never fail the booking flow that called this.
      try {
        await query(
          `INSERT INTO vendor_customer_profiles (vendor_id, customer_user_id, display_name) VALUES ($1, $2, $3)
           ON CONFLICT (vendor_id, customer_user_id) DO NOTHING`,
          [vendorId, result.customer.id, result.created ? (result.customer.name || null) : null]
        )
      } catch (err) {
        logger.warn({ err: err.message }, 'vendor customer profile upsert failed')
      }
    }
    return result
  }

  async _findOrCreateCustomer(vendorId, actor, { name, phone }) {
    const clean = digits(phone).slice(-10)
    if (clean.length !== 10) return fail('Enter a valid 10-digit phone number')
    const display = String(name || '').trim().slice(0, 100)
    const existing = await query('SELECT id, name, phone FROM users WHERE phone = $1 OR phone = $2 OR phone = $3 LIMIT 1', [clean, `+91${clean}`, `91${clean}`])
    if (existing.rows[0]) {
      const row = existing.rows[0]
      const caps = await getVendorCapabilities(vendorId)
      if (!caps.appSync) {
        // Standard vendor's POS: an existing LNDRY account is invisible to it. Until the vendor has
        // dealt with this person themselves it behaves exactly like a brand-new customer —
        // the vendor supplies the name, the account's own name is never shown or changed.
        if (!(await this._hasHistory(vendorId, row.id))) {
          if (!display) return fail('Customer name is required for a new customer')
          return { success: true, customer: { id: row.id, name: display, phone: clean }, created: true }
        }
        return { success: true, customer: { id: row.id, name: row.name || display, phone: row.phone }, created: false }
      }
      if (!row.name && display) await query('UPDATE users SET name = $2, updated_at = NOW() WHERE id = $1', [row.id, display])
      return { success: true, customer: { id: row.id, name: row.name || display, phone: row.phone }, created: false }
    }
    if (!display) return fail('Customer name is required for a new customer')
    const { rows } = await query(
      `INSERT INTO users (phone, name, role, referral_code) VALUES ($1, $2, 'CUSTOMER', $3) RETURNING id, name, phone`,
      [clean, display, referralCode()]
    )
    emitAudit('vendor_customer_created', {
      actor_user_id: actor.userId, actor_role: actor.role, target_type: 'user', target_id: rows[0].id,
      before: null, after: { phone: clean, vendorId }, ip_address: actor.ip, user_agent: actor.userAgent,
    })
    return { success: true, customer: rows[0], created: true }
  }

  /** Has this vendor already dealt with the person (a counter sale, an app order, or a ledger entry)? */
  async _hasHistory(vendorId, userId) {
    const { rows } = await query(
      `SELECT 1 FROM store_orders WHERE vendor_id = $1 AND customer_user_id = $2
       UNION ALL SELECT 1 FROM orders WHERE vendor_id = $1 AND user_id = $2
       UNION ALL SELECT 1 FROM vendor_customer_ledger WHERE vendor_id = $1 AND customer_user_id = $2
       LIMIT 1`,
      [vendorId, userId]
    )
    return rows.length > 0
  }

  async customerProfile(vendorId, customerId) {
    const { rows } = await query('SELECT id, name, phone, email FROM users WHERE id = $1', [customerId])
    if (!rows[0]) return null
    // A Standard vendor never receives an LNDRY account's e-mail address.
    if (!(await getVendorCapabilities(vendorId)).appSync) rows[0].email = null
    // Details this vendor keeps about the customer (counter edits) come first.
    const mine = (await query('SELECT display_name, email, notes, service_preferences, preferred_contact, marketing_consent FROM vendor_customer_profiles WHERE vendor_id = $1 AND customer_user_id = $2', [vendorId, customerId]).catch(() => ({ rows: [] }))).rows[0]
    if (mine?.display_name) rows[0].name = mine.display_name
    if (mine?.email) rows[0].email = mine.email
    const addressRows = (await query(
      `SELECT id, label, address_line1, address_line2, landmark, city, state, pincode, is_default FROM vendor_customer_addresses
        WHERE vendor_id = $1 AND customer_user_id = $2 AND archived = false ORDER BY is_default DESC, created_at ASC`,
      [vendorId, customerId]
    ).catch(() => ({ rows: [] }))).rows
    const orders = await this.listOrders(vendorId, { customerId, limit: 100 })
    const balance = await query(
      `SELECT COALESCE(SUM(debit_paise - credit_paise), 0)::bigint AS balance FROM vendor_customer_ledger WHERE vendor_id = $1 AND customer_user_id = $2`,
      [vendorId, customerId]
    ).catch(() => ({ rows: [{ balance: 0 }] }))
    return {
      customer: rows[0], orders, ledgerBalancePaise: Number(balance.rows[0]?.balance || 0), notes: mine?.notes || '', servicePreferences: mine?.service_preferences || '', preferredContact: mine?.preferred_contact || null, marketingConsent: mine?.marketing_consent ?? null,
      addresses: addressRows.map((a) => ({ id: a.id, label: a.label, addressLine1: a.address_line1, addressLine2: a.address_line2 || '', landmark: a.landmark || '', city: a.city || '', state: a.state || '', pincode: a.pincode || '', isDefault: a.is_default })),
    }
  }

  // ── Pricing ──────────────────────────────────────────────────────────────

  /**
   * Prices counter lines from the vendor's POS catalogue (pos_prices) — never from the marketplace
   * rates, so a POS price of ₹90 is used even when the app price is ₹80. Lines name a POS garment
   * and POS service; ids from before the POS catalogue existed (the LNDRY garment/service ids a
   * saved draft may still hold) are matched through the link kept on the imported rows.
   */
  async _priceItems(vendorId, items, customerUserId = null) {
    if (!Array.isArray(items) || !items.length) return fail('Select at least one garment.')
    const wanted = items.map((item) => ({ garment: item.garmentId ?? item.garmentTypeId, service: item.serviceId ?? item.vendorServiceId, qty: item.qty }))
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (wanted.some((line) => !uuid.test(String(line.garment)) || !uuid.test(String(line.service)))) return fail('Each garment line needs a garment and a service.')
    const seen = new Set()
    for (const line of wanted) {
      const key = `${line.garment}:${line.service}`
      if (seen.has(key)) return fail('Duplicate garment and service lines must be combined.')
      seen.add(key)
    }
    await this.posCatalogue.ensureFresh(vendorId, { maxAgeMs: 10_000 })
    const { rows } = await query(
      `SELECT p.rate_paise, p.customer_user_id, p.active AS price_active,
              g.id AS garment_id, g.name AS garment_name, g.unit, g.active AS garment_active, g.marketplace_garment_type_id,
              NULLIF(concat_ws(' / ', pc.name, c.name), '') AS category_name,
              s.id AS service_id, s.name AS service_name, s.active AS service_active, s.marketplace_service_id
       FROM pos_prices p
       JOIN pos_garments g ON g.id = p.garment_id AND g.vendor_id = p.vendor_id
       JOIN pos_services s ON s.id = p.service_id AND s.vendor_id = p.vendor_id
       LEFT JOIN pos_categories c ON c.id = g.category_id AND c.vendor_id = p.vendor_id
       LEFT JOIN pos_categories pc ON pc.id = c.parent_id AND pc.vendor_id = p.vendor_id
       WHERE p.vendor_id = $1 AND (p.customer_user_id IS NULL OR p.customer_user_id = $4)
         AND (g.id = ANY($2::uuid[]) OR g.marketplace_garment_type_id = ANY($2::uuid[]))
         AND (s.id = ANY($3::uuid[]) OR s.marketplace_service_id = ANY($3::uuid[]))`,
      [vendorId, wanted.map((l) => l.garment), wanted.map((l) => l.service), customerUserId]
    )
    const priced = []
    let subtotalPaise = 0
    for (const line of wanted) {
      const matches = rows.filter((r) => (r.garment_id === line.garment || r.marketplace_garment_type_id === line.garment) && (r.service_id === line.service || r.marketplace_service_id === line.service))
      // A price set for this customer wins over the general price.
      const rate = matches.find((r) => r.customer_user_id && r.price_active && r.garment_active && r.service_active) || matches.find((r) => !r.customer_user_id && r.price_active && r.garment_active && r.service_active)
      if (!rate) return fail('No active price exists for this garment and service.')
      const qty = Number(line.qty)
      if (!Number.isFinite(qty) || qty <= 0) return fail('Each garment line needs a positive quantity.')
      if (PIECE_UNITS.has(String(rate.unit).toLowerCase()) && !Number.isInteger(qty)) return fail(`${rate.garment_name} must be a whole number of pieces.`)
      const amountPaise = Math.round(rate.rate_paise * qty)
      subtotalPaise += amountPaise
      priced.push({
        garmentId: rate.garment_id, serviceId: rate.service_id,
        garmentTypeId: rate.marketplace_garment_type_id || null, vendorServiceId: rate.marketplace_service_id || null,
        name: rate.garment_name, serviceName: rate.service_name, categoryName: rate.category_name || null, unit: rate.unit, qty, ratePaise: rate.rate_paise, amountPaise,
      })
    }
    return { success: true, priced, subtotalPaise }
  }

  /**
   * THE price calculation for a counter order — the POS summary, the payment, the stored order, the
   * receipt and the invoice all use exactly this, and it returns the labelled lines with it.
   *
   *   subtotal
   *   + additional charges  (each rule: a % of the subtotal, or a flat amount; plus a manual amount)
   *   − discounts           (each rule: a % of the SUBTOTAL, or a flat amount; plus a manual amount)
   *   = taxable amount
   *   + GST                 (the chosen rate on the taxable amount)
   *   = grand total
   *
   * Everything is whole paise, each line rounded once; the total is the sum of the lines shown.
   */
  async quote(vendorId, input, customerUserId = input.customer?.id || input.customerId || null) {
    // A malformed id would reach Postgres as a uuid cast and surface as a 500; it is the caller's mistake (400).
    if (customerUserId && !UUID_RE.test(String(customerUserId))) return fail(BAD_CUSTOMER)
    const items = await this._priceItems(vendorId, input.items, customerUserId)
    if (!items.success) return items
    const chargeIds = input.chargeRuleIds || []
    const discountIds = input.discountRuleIds || []
    const [chargeRules, discountRules] = await Promise.all([
      chargeIds.length ? this.adjustmentRules.findByIds(vendorId, chargeIds) : [],
      discountIds.length ? this.adjustmentRules.findByIds(vendorId, discountIds) : [],
    ])
    const subtotal = items.subtotalPaise
    // Lines appear in the order the operator picked the rules, not in whatever order the database returns them.
    const inPickedOrder = (picked) => (a, b) => picked.indexOf(a.id) - picked.indexOf(b.id)

    const ruleLine = (rule, base, name) => {
      const percent = rule.type === 'PERCENTAGE' ? rule.percentageBps / 100 : null
      return {
        label: percent === null ? name : `${name} (${percentText(percent)}%)`,
        percent,
        amountPaise: amountForRule(rule, base),
        ruleId: rule.id,
      }
    }
    const charges = chargeRules.filter((r) => r.kind === 'CHARGE').sort(inPickedOrder(chargeIds)).map((rule) => ruleLine(rule, subtotal, 'Additional Charge'))
    const manualCharge = Math.max(0, Math.round(Number(input.chargesPaise) || 0))
    if (manualCharge > 0) charges.push({ label: 'Additional Charge', percent: null, amountPaise: manualCharge })
    const chargeLines = charges.filter((line) => line.amountPaise > 0)
    const chargesPaise = chargeLines.reduce((sum, line) => sum + line.amountPaise, 0)

    const discounts = discountRules.filter((r) => r.kind === 'DISCOUNT').sort(inPickedOrder(discountIds)).map((rule) => ruleLine(rule, subtotal, 'Discount'))
    const manualDiscount = Math.max(0, Math.round(Number(input.discountsPaise) || 0))
    if (manualDiscount > 0) discounts.push({ label: 'Discount', percent: null, amountPaise: manualDiscount })
    // A discount can never take the bill below zero: later lines are trimmed first.
    let room = subtotal + chargesPaise
    const discountLines = []
    for (const line of discounts) {
      const amountPaise = Math.min(line.amountPaise, room)
      room -= amountPaise
      if (amountPaise > 0) discountLines.push({ ...line, amountPaise })
    }
    const discountsPaise = discountLines.reduce((sum, line) => sum + line.amountPaise, 0)

    const taxablePaise = subtotal + chargesPaise - discountsPaise
    const taxRateBps = Math.max(0, Math.min(10000, Math.round((Number(input.taxRatePercent) || 0) * 100)))
    const taxPaise = Math.round(taxablePaise * taxRateBps / 10000)
    const breakdown = {
      charges: chargeLines,
      discounts: discountLines,
      tax: taxRateBps > 0 ? { label: 'GST', percent: taxRateBps / 100, amountPaise: taxPaise } : null,
    }
    return {
      success: true,
      quote: { items: items.priced, subtotalPaise: subtotal, chargesPaise, discountsPaise, taxablePaise, taxRateBps, taxPaise, totalPaise: taxablePaise + taxPaise, breakdown },
    }
  }

  // ── Booking ──────────────────────────────────────────────────────────────

  async book(vendorId, actor, input) {
    const mode = input.paymentMode ? String(input.paymentMode).toUpperCase().replace(/\s+/g, '_') : 'PAY_LATER'
    if (mode !== 'PAY_LATER' && !PAYMENT_MODES.includes(mode)) return fail(`paymentMode must be Pay Later or one of ${PAYMENT_MODES.join(', ')}`)
    if (!input.expectedDeliveryDate || Number.isNaN(Date.parse(input.expectedDeliveryDate))) return fail('An expected delivery date is required')
    const deliveryMode = parseDeliveryMode(input.deliveryMode)
    if (deliveryMode === 'INVALID') return fail(`deliveryMode must be one of ${DELIVERY_MODES.join(', ')}`)
    const isExpress = parseFlag(input.isExpress)
    if (isExpress === 'INVALID') return fail('isExpress must be true or false')

    let customerId = input.customer?.id
    if (customerId && !UUID_RE.test(String(customerId))) return fail(BAD_CUSTOMER)
    if (!customerId) {
      const created = await this.findOrCreateCustomer(vendorId, actor, { name: input.customer?.name, phone: input.customer?.phone })
      if (!created.success) return created
      customerId = created.customer.id
    }
    const customer = (await query('SELECT id, name, phone FROM users WHERE id = $1', [customerId])).rows[0]
    if (!customer) return fail('Customer not found', 'NOT_FOUND', 404)

    const quoted = await this.quote(vendorId, input, customerId)
    if (!quoted.success) return quoted
    const q = quoted.quote

    // Using the LNDRY wallet at the POS counter is a Partner/Exclusive feature (app checkout is
    // unaffected); a Standard vendor's POS can neither redeem
    // from it nor record a sale as paid by it.
    // Applying a redemption the customer ALREADY confirmed is settling a debit that happened while this vendor had
    // wallet access, so it still works if the vendor's type changed in between (otherwise the customer would be out of
    // pocket for a sale that cannot be booked). Anything new needs wallet access right now.
    const redemptionId = input.walletRedemption?.requestId
    const confirmedEarlier = redemptionId
      ? (await query(`SELECT 1 FROM wallet_redemption_requests WHERE id = $1 AND vendor_id = $2 AND status IN ('AUTHORIZED', 'CONFIRMED')`, [redemptionId, vendorId])).rows.length > 0
      : false
    if ((redemptionId || mode === 'WALLET') && !confirmedEarlier && !(await getVendorCapabilities(vendorId)).walletAccess) {
      return fail(WALLET_RESTRICTED_MESSAGE, TIER_RESTRICTED, 403)
    }

    // Wallet leg. The customer approved with the one-time code, which RESERVED the amount (AUTHORIZED). The wallet is
    // debited below, INSIDE the transaction that creates the order — so the money moves only if the order exists.
    // (Older redemptions, CONFIRMED before that model, were already debited at approval and are just linked.)
    let walletPaise = 0
    let walletRequestId = null
    let walletNeedsCapture = false
    if (input.walletRedemption?.requestId) {
      const { rows } = await query(
        `SELECT id, amount_paise, status, customer_user_id, hold_expires_at, wallet_transaction_id FROM wallet_redemption_requests WHERE id = $1 AND vendor_id = $2`,
        [input.walletRedemption.requestId, vendorId]
      )
      const request = rows[0]
      const alreadyDebited = request?.status === 'CONFIRMED' && Boolean(request.wallet_transaction_id)
      const reserved = request?.status === 'AUTHORIZED' && new Date(request.hold_expires_at) > new Date()
      if (request && !alreadyDebited && !reserved && ['AUTHORIZED', 'EXPIRED'].includes(request.status)) {
        return fail('The wallet approval expired. Ask the customer to approve the wallet payment again — nothing was taken from their wallet.', 'WALLET_AUTHORIZATION_EXPIRED', 409)
      }
      if (!request || (!alreadyDebited && !reserved)) return fail('The wallet redemption was not confirmed by the customer.', 'WALLET_NOT_CONFIRMED')
      if (request.customer_user_id !== customerId) return fail('The wallet redemption belongs to a different customer.', 'WALLET_CUSTOMER_MISMATCH')
      const used = await query('SELECT 1 FROM store_orders WHERE wallet_redemption_request_id = $1 LIMIT 1', [request.id])
      if (used.rows.length) return fail('This wallet redemption was already applied to an order.', 'WALLET_ALREADY_USED')
      walletPaise = Math.min(request.amount_paise, q.totalPaise)
      walletRequestId = request.id
      walletNeedsCapture = reserved
    }
    // 'WALLET' as the payment mode is only real when a confirmed redemption covers the whole sale;
    // otherwise it would record a wallet payment that no wallet was ever debited for.
    if (mode === 'WALLET' && walletPaise < q.totalPaise) return fail('Pay with the wallet only after the customer has confirmed a redemption that covers the full amount.', 'WALLET_NOT_CONFIRMED')
    const cashPaise = mode === 'PAY_LATER' ? 0 : Math.max(0, q.totalPaise - walletPaise)
    const paidPaise = walletPaise + cashPaise

    let cashShiftId = null
    if (mode === 'CASH') {
      const shift = await this.cashShifts.findOpen(vendorId, input.cashRegister || 'Main counter')
      cashShiftId = shift?.id ?? null
    }

    const orderNumber = `LND-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`
    const orderId = randomUUID()
    const bulkWeightKg = q.items.filter((i) => !PIECE_UNITS.has(String(i.unit).toLowerCase())).reduce((sum, i) => sum + i.qty, 0)
    const hasBulk = q.items.some((i) => !PIECE_UNITS.has(String(i.unit).toLowerCase()))

    const client = await getClient()
    const tags = []
    const containerTags = []
    let order
    try {
      await client.query('BEGIN')
      const insert = await client.query(
        `INSERT INTO store_orders (
           id, vendor_id, customer_user_id, pos_order_id, order_number, items,
           subtotal_paise, discount_paise, charges_paise, tax_paise, tax_rate_bps, total_paise,
           payment_method, amount_paid_paise, payment_reference, wallet_amount_paise, wallet_redemption_request_id,
           cash_shift_id, status, source, order_date, expected_delivery_date, fulfillment_mode, delivery_address,
           service_zone, notes, photo_path, app_synced, price_breakdown, delivery_mode, is_express
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'BOOKED','COUNTER',$19,$20,$21,$22,$23,$24,$25,
           COALESCE((SELECT v.vendor_type IN ('PARTNER', 'EXCLUSIVE') FROM vendors v WHERE v.id = $2), FALSE), $26, $27, $28)
         RETURNING id`,
        [
          orderId, vendorId, customerId, String(input.idempotencyKey || `CO-${orderId}`), orderNumber, JSON.stringify(q.items),
          q.subtotalPaise, q.discountsPaise, q.chargesPaise, q.taxPaise, q.taxRateBps, q.totalPaise,
          mode === 'PAY_LATER' ? (walletPaise ? 'WALLET' : null) : mode, paidPaise, input.paymentReference ? String(input.paymentReference).slice(0, 120) : null,
          walletPaise, walletRequestId, cashShiftId,
          input.orderDate || new Date().toISOString().slice(0, 10), input.expectedDeliveryDate, input.fulfillmentMode || null,
          input.deliveryAddress || null, input.serviceZone || null, input.notes ? String(input.notes).slice(0, 1000) : null, input.photoPath || null,
          JSON.stringify(q.breakdown), deliveryMode || 'WALK_IN', isExpress === true,
        ]
      )

      await client.query(
        `INSERT INTO store_order_status_events (store_order_id, vendor_id, from_status, to_status, actor_user_id) VALUES ($1,$2,NULL,'BOOKED',$3)`,
        [orderId, vendorId, actor.userId]
      )
      if (walletNeedsCapture) {
        const captured = await this.walletRedemption.captureInTransaction(client, { requestId: walletRequestId, vendorId, customerUserId: customerId, applyPaise: walletPaise })
        if (!captured.ok) throw Object.assign(new Error(captured.message), { walletCapture: captured })
      }

      if (walletPaise > 0) {
        await client.query(
          `INSERT INTO store_order_payments (store_order_id, vendor_id, amount_paise, mode, reference, created_by) VALUES ($1,$2,$3,'WALLET',$4,$5)`,
          [orderId, vendorId, walletPaise, walletRequestId, actor.userId]
        )
      }
      if (cashPaise > 0) {
        await client.query(
          `INSERT INTO store_order_payments (store_order_id, vendor_id, amount_paise, mode, reference, cash_shift_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [orderId, vendorId, cashPaise, mode, input.paymentReference || null, cashShiftId, actor.userId]
        )
      }

      // Garment tags for piece lines; bag tags for weight-billed lines.
      for (let index = 0; index < q.items.length; index += 1) {
        const line = q.items[index]
        if (!PIECE_UNITS.has(String(line.unit).toLowerCase())) continue
        for (let sequence = 1; sequence <= line.qty; sequence += 1) {
          const tagCode = tag('ELT')
          const unit = (await client.query(
            `INSERT INTO vendor_garment_units (vendor_id, order_id, order_line_id, store_line_index, customer_user_id, garment_type_id, garment_name, sequence, active_tag_code, created_by)
             VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [vendorId, orderId, index, customerId, line.garmentTypeId, line.name, sequence, tagCode, actor.userId]
          )).rows[0]
          await client.query('INSERT INTO vendor_garment_tag_history (unit_id, tag_code, issued_by) VALUES ($1,$2,$3)', [unit.id, tagCode, actor.userId])
          await client.query(
            `INSERT INTO vendor_garment_unit_events (unit_id, event_type, to_state, location, actor_id, note) VALUES ($1,'CREATED','INTAKE','Intake',$2,'Created at counter booking')`,
            [unit.id, actor.userId]
          )
          tags.push({
            unitId: unit.id, tagNumber: tagCode, tagKind: 'garment', orderNumber, customer: customer.name || customer.phone,
            garment: line.name, service: line.serviceName, category: line.categoryName || undefined, sequence, total: line.qty,
            orderDate: input.orderDate || new Date().toISOString().slice(0, 10), expectedDeliveryDate: input.expectedDeliveryDate,
          })
        }
      }
      if (hasBulk) {
        const count = Math.max(1, Math.min(50, Math.trunc(Number(input.containerCount) || 1)))
        for (let sequence = 1; sequence <= count; sequence += 1) {
          const tagCode = tag('ELB')
          const container = (await client.query(
            `INSERT INTO vendor_laundry_containers (vendor_id, order_id, customer_user_id, tag_code, sequence, total_count, weight_kg, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
            [vendorId, orderId, customerId, tagCode, sequence, count, count === 1 ? Math.round(bulkWeightKg * 100) / 100 : null, actor.userId]
          )).rows[0]
          await client.query(
            `INSERT INTO vendor_laundry_container_events (container_id, event_type, to_state, location, actor_id, note) VALUES ($1,'CREATED','INTAKE','Intake',$2,'Created at counter booking')`,
            [container.id, actor.userId]
          )
          containerTags.push({
            containerId: container.id, tagNumber: tagCode, tagKind: 'container', orderNumber, customer: customer.name || customer.phone,
            garment: 'Bag', service: 'Bulk laundry', sequence, total: count, weightKg: count === 1 ? bulkWeightKg : undefined,
            orderDate: input.orderDate || new Date().toISOString().slice(0, 10), expectedDeliveryDate: input.expectedDeliveryDate,
          })
        }
      }
      await client.query('COMMIT')
      void insert
    } catch (error) {
      await client.query('ROLLBACK')
      // The wallet could not be charged (the approval lapsed, or the balance is no longer there): the whole booking is
      // undone — no order, no wallet debit — and the operator is told why.
      if (error.walletCapture) return fail(error.walletCapture.message, error.walletCapture.code, 409)
      throw error
    } finally {
      client.release()
    }

    // Post-commit bookkeeping — a failure here never loses the booked order.
    try {
      for (const unit of tags) {
        await this.productionTasks.onGarmentUnitTransitioned(vendorId, actor.userId, { garmentUnitId: unit.unitId, orderId, nextState: 'INTAKE', note: 'Created at counter booking' })
      }
      const reason = `Counter order ${orderNumber}`
      await this.ledger.append(vendorId, actor, { customerUserId: customerId, entryType: 'INVOICE_DEBIT', debitPaise: q.totalPaise, referenceType: 'store_order', referenceId: orderId, reason })
      if (paidPaise > 0) {
        await this.ledger.append(vendorId, actor, { customerUserId: customerId, entryType: 'PAYMENT_CREDIT', creditPaise: paidPaise, referenceType: 'store_order', referenceId: orderId, reason: `Payment for ${orderNumber}` })
      }
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('counter order bookkeeping failed', error)
    }

    emitAudit('vendor_counter_order_booked', {
      actor_user_id: actor.userId, actor_role: actor.role, target_type: 'store_order', target_id: orderId,
      before: null, after: { orderNumber, totalPaise: q.totalPaise, paymentMode: mode }, ip_address: actor.ip, user_agent: actor.userAgent,
    })
    order = await this.getOrder(vendorId, orderId)
    return { success: true, order, quote: q, tags, containerTags, customer }
  }

  // ── Reading ──────────────────────────────────────────────────────────────

  // `tile` filters like a POS Home tile (see vendor-pos-dashboard/home-tile-filters.js).
  // `status` may be one status or a comma list ("BOOKED,PICKED_UP" = the Booked tab). `offset` pages through
  // a long list; `paymentDue=true` keeps orders that still owe money (cancelled orders owe nothing).
  async listOrders(vendorId, { status, search, from, to, customerId, deliveryMode, express, paymentDue, tile, limit = 100, offset = 0 } = {}) {
    const params = [vendorId]
    const where = ['so.vendor_id = $1', "so.source <> 'DESKTOP_PUSH'"]
    const statuses = String(status || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    if (statuses.length) { params.push(statuses); where.push(`so.status = ANY($${params.length}::text[])`) }
    // `tile` = exactly the orders a POS Home tile counts (same condition as the dashboard); an unknown tile matches nothing.
    if (tile) {
      const condition = Object.hasOwn(HOME_TILE_CONDITIONS, tile) ? HOME_TILE_CONDITIONS[tile] : null
      if (!condition) where.push('FALSE')
      else {
        let sql = condition('so', '@TODAY@')
        if (sql.includes('@TODAY@')) { params.push(serverToday()); sql = sql.replaceAll('@TODAY@', `$${params.length}::date`) }
        where.push(`(${sql})`)
      }
    }
    if (paymentDue === true || paymentDue === 'true') where.push("so.total_paise > COALESCE(so.amount_paid_paise, 0) AND so.status <> 'CANCELLED'")
    if (customerId) { params.push(customerId); where.push(`so.customer_user_id = $${params.length}`) }
    const mode = parseDeliveryMode(deliveryMode)
    if (mode && mode !== 'INVALID') { params.push(mode); where.push(`so.delivery_mode = $${params.length}`) }
    if (express === true || express === 'true') where.push('so.is_express = TRUE')
    if (from) { params.push(from); where.push(`so.placed_at >= $${params.length}::date`) }
    if (to) { params.push(to); where.push(`so.placed_at < ($${params.length}::date + 1)`) }
    if (search) {
      params.push(`%${String(search).toLowerCase()}%`)
      const n = params.length
      where.push(`(lower(so.order_number) LIKE $${n} OR lower(COALESCE(NULLIF(vcp.display_name, ''), u.name, '')) LIKE $${n} OR u.phone LIKE $${n})`)
    }
    params.push(Math.min(Number(limit) || 100, 500))
    params.push(Math.max(Math.floor(Number(offset)) || 0, 0))
    const { rows } = await query(`SELECT ${ORDER_SELECT} ${ORDER_FROM} WHERE ${where.join(' AND ')} ORDER BY so.placed_at DESC, so.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)
    return rows.map(presentOrder)
  }

  async getOrder(vendorId, id) {
    const { rows } = await query(`SELECT ${ORDER_SELECT} ${ORDER_FROM} WHERE so.vendor_id = $1 AND so.id = $2`, [vendorId, id])
    return rows[0] ? presentOrder(rows[0]) : null
  }

  async getDetail(vendorId, id) {
    const order = await this.getOrder(vendorId, id)
    if (!order) return null
    const [units, containers, payments, history] = await Promise.all([
      query(
        `SELECT gu.id, gu.active_tag_code, gu.sequence, gu.store_line_index, gu.state, gu.location, gu.condition, gu.created_at, gu.updated_at, COALESCE(gu.garment_name, gt.name) AS garment_name
         FROM vendor_garment_units gu LEFT JOIN garment_types gt ON gt.id = gu.garment_type_id
         WHERE gu.vendor_id = $1 AND gu.order_id = $2 ORDER BY gu.store_line_index, gu.sequence`, [vendorId, id]),
      query(
        `SELECT id, tag_code, sequence, total_count, weight_kg, state, location, condition, created_at, updated_at, delivered_at
         FROM vendor_laundry_containers WHERE vendor_id = $1 AND order_id = $2 ORDER BY sequence`, [vendorId, id]),
      this.listPayments(vendorId, id),
      query(
        `SELECT e.id, e.from_status, e.to_status, e.note, e.created_at, u.name AS actor_name
         FROM store_order_status_events e LEFT JOIN users u ON u.id = e.actor_user_id
         WHERE e.store_order_id = $1 AND e.vendor_id = $2 ORDER BY e.created_at, e.id`, [id, vendorId]),
    ])
    return {
      order,
      history: history.rows.map((e) => ({ id: e.id, from: e.from_status, to: e.to_status, note: e.note, by: e.actor_name || null, at: e.created_at })),
      units: units.rows.map((u) => ({ id: u.id, tagCode: u.active_tag_code, sequence: u.sequence, itemIndex: u.store_line_index, state: u.state, location: u.location, condition: u.condition, garmentName: u.garment_name, createdAt: u.created_at, updatedAt: u.updated_at })),
      containers: containers.rows.map((c) => ({ id: c.id, tagCode: c.tag_code, sequence: c.sequence, total: c.total_count, weightKg: c.weight_kg == null ? null : Number(c.weight_kg), state: c.state, location: c.location, condition: c.condition, createdAt: c.created_at, updatedAt: c.updated_at, deliveredAt: c.delivered_at })),
      payments,
    }
  }

  async listPayments(vendorId, orderId) {
    const { rows } = await query(
      `SELECT id, amount_paise, mode, reference, created_at FROM store_order_payments WHERE vendor_id = $1 AND store_order_id = $2 ORDER BY created_at`,
      [vendorId, orderId]
    )
    return rows.map((r) => ({ id: r.id, amountPaise: r.amount_paise, mode: r.mode, reference: r.reference, createdAt: r.created_at }))
  }

  // ── Changing an order ────────────────────────────────────────────────────

  async update(vendorId, actor, id, patch) {
    const order = await this.getOrder(vendorId, id)
    if (!order) return fail('Order not found', 'NOT_FOUND', 404)
    if (['DELIVERED', 'CANCELLED'].includes(order.status)) return fail('A delivered or cancelled order can no longer be edited', 'ORDER_CLOSED', 409)
    if (patch.version !== undefined && patch.version !== order.version) return fail('This order was changed by someone else. Reload and try again.', 'VERSION_CONFLICT', 409)
    const deliveryMode = parseDeliveryMode(patch.deliveryMode)
    if (deliveryMode === 'INVALID') return fail(`deliveryMode must be one of ${DELIVERY_MODES.join(', ')}`)
    const isExpress = parseFlag(patch.isExpress)
    if (isExpress === 'INVALID') return fail('isExpress must be true or false')
    let itemEdit = null
    if (patch.items !== undefined) {
      itemEdit = await this._planItemEdit(vendorId, order, patch.items)
      if (!itemEdit.success) return itemEdit
      // `preview: true` answers "what would this cost?" without changing anything.
      if (patch.preview === true) {
        const { subtotalPaise, chargesPaise, discountsPaise, taxPaise, totalPaise, priced } = itemEdit
        return { success: true, order, preview: { items: priced, subtotalPaise, chargesPaise, discountsPaise, taxPaise, totalPaise, previousTotalPaise: order.totalPaise, amountPaidPaise: order.amountPaidPaise } }
      }
    }
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const { rows } = await client.query(
        `UPDATE store_orders SET
           notes = COALESCE($3, notes), expected_delivery_date = COALESCE($4::date, expected_delivery_date),
           delivery_address = COALESCE($5, delivery_address), service_zone = COALESCE($6, service_zone),
           fulfillment_mode = COALESCE($7, fulfillment_mode), delivery_mode = COALESCE($8, delivery_mode), is_express = COALESCE($9::boolean, is_express),
           version = version + 1, updated_at = NOW()
         WHERE id = $1 AND vendor_id = $2 RETURNING id`,
        [id, vendorId, patch.notes ?? null, patch.expectedDeliveryDate ?? null, patch.deliveryAddress ?? null, patch.serviceZone ?? null, patch.fulfillmentMode ?? null, deliveryMode, isExpress]
      )
      if (!rows[0]) {
        await client.query('ROLLBACK')
        return fail('Order not found', 'NOT_FOUND', 404)
      }
      if (itemEdit) await this._applyItemEdit(client, vendorId, actor, order, itemEdit)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    if (itemEdit) await this._afterItemEdit(vendorId, actor, order, itemEdit)
    return { success: true, order: await this.getOrder(vendorId, id) }
  }

  /**
   * Replaces the garment lines of an order that has not started processing, and re-prices it with the SAME rules
   * the booking used: the price list for the lines, percentage charges/discounts re-applied to the new subtotal,
   * flat and manual amounts kept, and the GST rate kept. Returns the plan; nothing is written here.
   */
  async _planItemEdit(vendorId, order, items) {
    const locked = fail('Garments can only be changed before processing starts. Cancel this order and book a new one.', 'ITEMS_LOCKED', 409)
    if (!['BOOKED', 'PICKED_UP'].includes(order.status)) return locked
    const [units, containers] = await Promise.all([
      query(`SELECT id, state, store_line_index, sequence, garment_name, active_tag_code FROM vendor_garment_units WHERE vendor_id = $1 AND order_id = $2 AND state <> 'CANCELLED' ORDER BY store_line_index, sequence`, [vendorId, order.id]),
      query(`SELECT id, state FROM vendor_laundry_containers WHERE vendor_id = $1 AND order_id = $2 AND state <> 'CANCELLED'`, [vendorId, order.id]),
    ])
    if (units.rows.some((u) => u.state !== 'INTAKE') || containers.rows.some((c) => c.state !== 'INTAKE')) return locked

    const priced = await this._priceItems(vendorId, items, order.customer.id)
    if (!priced.success) return priced
    const subtotal = priced.subtotalPaise
    const before = order.priceBreakdown || {}
    const reapply = (line) => ({ ...line, amountPaise: line.percent != null ? Math.round(subtotal * Math.round(line.percent * 100) / 10000) : line.amountPaise })
    const chargeLines = (before.charges || []).map(reapply).filter((l) => l.amountPaise > 0)
    const chargesPaise = chargeLines.reduce((sum, l) => sum + l.amountPaise, 0)
    let room = subtotal + chargesPaise
    const discountLines = []
    for (const line of (before.discounts || []).map(reapply)) {
      const amountPaise = Math.min(line.amountPaise, room)
      room -= amountPaise
      if (amountPaise > 0) discountLines.push({ ...line, amountPaise })
    }
    const discountsPaise = discountLines.reduce((sum, l) => sum + l.amountPaise, 0)
    const taxablePaise = subtotal + chargesPaise - discountsPaise
    const taxRateBps = order.taxRateBps || 0
    const taxPaise = Math.round(taxablePaise * taxRateBps / 10000)
    const totalPaise = taxablePaise + taxPaise
    if (totalPaise < order.amountPaidPaise) {
      return fail('The new total is less than what the customer has already paid. Refund the difference first, or keep the total at or above the amount paid.', 'TOTAL_BELOW_PAID', 409)
    }
    const breakdown = { charges: chargeLines, discounts: discountLines, tax: taxRateBps > 0 ? { label: 'GST', percent: taxRateBps / 100, amountPaise: taxPaise } : null }
    return { success: true, priced: priced.priced, subtotalPaise: subtotal, chargesPaise, discountsPaise, taxPaise, taxRateBps, totalPaise, breakdown, units: units.rows, containers: containers.rows }
  }

  async _applyItemEdit(client, vendorId, actor, order, plan) {
    await client.query(
      `UPDATE store_orders SET items = $3, subtotal_paise = $4, charges_paise = $5, discount_paise = $6, tax_paise = $7, total_paise = $8, price_breakdown = $9
       WHERE id = $1 AND vendor_id = $2`,
      [order.id, vendorId, JSON.stringify(plan.priced), plan.subtotalPaise, plan.chargesPaise, plan.discountsPaise, plan.taxPaise, plan.totalPaise, JSON.stringify(plan.breakdown)]
    )
    // Garment tags follow the lines: a line that stays keeps its tags (extra ones are cancelled, missing ones issued).
    const lineKey = (line) => `${line.garmentId}:${line.serviceId}`
    const oldItems = order.items || []
    const oldIndexByKey = new Map(oldItems.map((line, index) => [lineKey(line), index]))
    const isPiece = (line) => PIECE_UNITS.has(String(line.unit).toLowerCase())
    const keep = new Set()
    plan.newUnits = []
    plan.cancelledUnits = []
    // Free the (line, sequence) slots first so lines can be re-indexed without a unique-index clash.
    await client.query(`UPDATE vendor_garment_units SET store_line_index = NULL WHERE vendor_id = $1 AND order_id = $2 AND state <> 'CANCELLED'`, [vendorId, order.id])
    for (let index = 0; index < plan.priced.length; index += 1) {
      const line = plan.priced[index]
      if (!isPiece(line)) continue
      const oldIndex = oldIndexByKey.get(lineKey(line))
      const existing = oldIndex === undefined ? [] : plan.units.filter((u) => u.store_line_index === oldIndex).sort((a, b) => a.sequence - b.sequence)
      const kept = existing.slice(0, line.qty)
      for (const [position, unit] of kept.entries()) {
        keep.add(unit.id)
        await client.query('UPDATE vendor_garment_units SET store_line_index = $2, sequence = $3 WHERE id = $1', [unit.id, index, position + 1])
      }
      for (let sequence = kept.length + 1; sequence <= line.qty; sequence += 1) {
        const tagCode = tag('ELT')
        const unit = (await client.query(
          `INSERT INTO vendor_garment_units (vendor_id, order_id, order_line_id, store_line_index, customer_user_id, garment_type_id, garment_name, sequence, active_tag_code, created_by)
           VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [vendorId, order.id, index, order.customer.id, line.garmentTypeId, line.name, sequence, tagCode, actor.userId]
        )).rows[0]
        await client.query('INSERT INTO vendor_garment_tag_history (unit_id, tag_code, issued_by) VALUES ($1,$2,$3)', [unit.id, tagCode, actor.userId])
        await client.query(
          `INSERT INTO vendor_garment_unit_events (unit_id, event_type, to_state, location, actor_id, note) VALUES ($1,'CREATED','INTAKE','Intake',$2,'Added when the order was edited')`,
          [unit.id, actor.userId]
        )
        plan.newUnits.push(unit.id)
      }
    }
    for (const unit of plan.units) {
      if (keep.has(unit.id)) continue
      await client.query(`UPDATE vendor_garment_units SET state = 'CANCELLED', updated_at = NOW() WHERE id = $1`, [unit.id])
      await client.query(
        `INSERT INTO vendor_garment_unit_events (unit_id, event_type, from_state, to_state, location, actor_id, note) VALUES ($1,'STATE_TRANSITION','INTAKE','CANCELLED','Intake',$2,'Removed when the order was edited')`,
        [unit.id, actor.userId]
      )
      plan.cancelledUnits.push(unit.id)
    }
    // Weight-billed lines live in bags: keep the bag weight right, add a bag if the order now needs one, drop them if not.
    const bulk = plan.priced.filter((line) => !isPiece(line))
    const bulkWeightKg = Math.round(bulk.reduce((sum, line) => sum + line.qty, 0) * 100) / 100
    if (!bulk.length) {
      await client.query(`UPDATE vendor_laundry_containers SET state = 'CANCELLED', updated_at = NOW() WHERE vendor_id = $1 AND order_id = $2 AND state = 'INTAKE'`, [vendorId, order.id])
    } else if (!plan.containers.length) {
      const container = (await client.query(
        `INSERT INTO vendor_laundry_containers (vendor_id, order_id, customer_user_id, tag_code, sequence, total_count, weight_kg, created_by)
         VALUES ($1,$2,$3,$4,1,1,$5,$6) RETURNING id`,
        [vendorId, order.id, order.customer.id, tag('ELB'), bulkWeightKg, actor.userId]
      )).rows[0]
      await client.query(
        `INSERT INTO vendor_laundry_container_events (container_id, event_type, to_state, location, actor_id, note) VALUES ($1,'CREATED','INTAKE','Intake',$2,'Added when the order was edited')`,
        [container.id, actor.userId]
      )
    } else if (plan.containers.length === 1) {
      await client.query('UPDATE vendor_laundry_containers SET weight_kg = $2, updated_at = NOW() WHERE id = $1', [plan.containers[0].id, bulkWeightKg])
    }
  }

  async _afterItemEdit(vendorId, actor, order, plan) {
    try {
      for (const unitId of plan.newUnits) {
        await this.productionTasks.onGarmentUnitTransitioned(vendorId, actor.userId, { garmentUnitId: unitId, orderId: order.id, nextState: 'INTAKE', note: 'Added when the order was edited' })
      }
      for (const unitId of plan.cancelledUnits) {
        await this.productionTasks.onGarmentUnitTransitioned(vendorId, actor.userId, { garmentUnitId: unitId, orderId: order.id, nextState: 'CANCELLED', note: 'Removed when the order was edited' })
      }
      const delta = plan.totalPaise - order.totalPaise
      if (delta !== 0) {
        const reason = `Order ${order.orderNumber} edited`
        await this.ledger.append(vendorId, actor, delta > 0
          ? { customerUserId: order.customer.id, entryType: 'INVOICE_DEBIT', debitPaise: delta, referenceType: 'store_order', referenceId: order.id, reason }
          : { customerUserId: order.customer.id, entryType: 'ADJUSTMENT', creditPaise: -delta, referenceType: 'store_order', referenceId: order.id, reason })
      }
    } catch (error) {
      logger.error({ err: error }, 'counter order edit bookkeeping failed')
    }
    emitAudit('vendor_counter_order_items_edited', {
      actor_user_id: actor.userId, actor_role: actor.role, target_type: 'store_order', target_id: order.id,
      before: { totalPaise: order.totalPaise }, after: { totalPaise: plan.totalPaise, lines: plan.priced.length }, ip_address: actor.ip, user_agent: actor.userAgent,
    })
  }

  /**
   * Moves the order from the status the operator saw to the new one, and writes the history row, in ONE
   * statement. Returns false when the order is no longer in that status (someone else moved it first).
   */
  async _moveStatus(vendorId, id, fromStatus, toStatus, actor, { reason = null, note = null } = {}) {
    const { rows } = await query(
      `WITH moved AS (
         UPDATE store_orders SET status = $3, cancel_reason = COALESCE($6, cancel_reason), version = version + 1, updated_at = NOW()
         WHERE id = $1 AND vendor_id = $2 AND status = $4 RETURNING id
       )
       INSERT INTO store_order_status_events (store_order_id, vendor_id, from_status, to_status, actor_user_id, note)
       SELECT id, $2, $4, $3, $5, $7 FROM moved RETURNING id`,
      [id, vendorId, toStatus, fromStatus, actor.userId, reason, note]
    )
    return rows.length > 0
  }

  /**
   * "Mark ready anyway": garments and bags that were never scanned through the floor are moved forward along the
   * legal path to ASSEMBLY / READY, each step written to the tag's own history, so the order and its tags agree.
   */
  async _advanceForReady(vendorId, actor, orderId) {
    const note = 'Advanced with the order: it was marked Ready by the operator before this tag was scanned through every stage'
    const units = (await query(`SELECT id, state, location, condition FROM vendor_garment_units WHERE vendor_id = $1 AND order_id = $2 AND state = ANY($3::text[])`, [vendorId, orderId, ADVANCEABLE_UNIT_STATES])).rows
    for (const unit of units) {
      let from = unit.state
      for (const to of statePath(VendorGarmentUnitsRepository.TRANSITIONS, unit.state, 'ASSEMBLY') || []) {
        await this.garmentUnitsRepo.transition(unit.id, { state: to, location: unit.location, condition: unit.condition })
        await this.garmentUnitsRepo.appendEvent(unit.id, { eventType: 'STATE_TRANSITION', fromState: from, toState: to, location: unit.location, note, actorId: actor.userId })
        await this.productionTasks.onGarmentUnitTransitioned(vendorId, actor.userId, { garmentUnitId: unit.id, orderId, nextState: to, note })
        from = to
      }
    }
    const bags = (await query(`SELECT id, state, location, condition FROM vendor_laundry_containers WHERE vendor_id = $1 AND order_id = $2 AND state IN ('INTAKE','PROCESSING')`, [vendorId, orderId])).rows
    for (const bag of bags) {
      let from = bag.state
      for (const to of statePath(VendorLaundryContainersRepository.TRANSITIONS, bag.state, 'READY') || []) {
        await this.containersRepo.transition(bag.id, { state: to, location: bag.location, condition: bag.condition, deliveredAt: null })
        await this.containersRepo.appendEvent(bag.id, { eventType: 'STATE_TRANSITION', fromState: from, toState: to, location: bag.location, note, actorId: actor.userId })
        from = to
      }
    }
  }

  async transition(vendorId, actor, id, targetState, extra = {}) {
    const target = String(targetState || '').toUpperCase().replace(/\s+/g, '_')
    if (!STATES.includes(target)) return fail('Unknown order state')
    const order = await this.getOrder(vendorId, id)
    if (!order) return fail('Order not found', 'NOT_FOUND', 404)
    if (extra.version !== undefined && extra.version !== order.version) return fail('This order was changed by someone else. Reload and try again.', 'VERSION_CONFLICT', 409)
    if (!NEXT_STATES[order.status]?.includes(target)) return fail(`An order that is ${order.status.replace(/_/g, ' ').toLowerCase()} cannot move to ${target.replace(/_/g, ' ').toLowerCase()}`, 'INVALID_TRANSITION', 409)
    if (target === 'CANCELLED') return this.cancel(vendorId, actor, id, extra.reason)

    let advanced = null
    if (target === 'READY') {
      const { rows } = await query(
        `SELECT
           (SELECT COUNT(*) FROM vendor_garment_units WHERE vendor_id = $1 AND order_id = $2 AND state = ANY($3::text[]))::int AS garments,
           (SELECT COUNT(*) FROM vendor_garment_units WHERE vendor_id = $1 AND order_id = $2 AND state = 'MISSING')::int AS missing_garments,
           (SELECT COUNT(*) FROM vendor_laundry_containers WHERE vendor_id = $1 AND order_id = $2 AND state = 'INTAKE')::int AS bags,
           (SELECT COUNT(*) FROM vendor_laundry_containers WHERE vendor_id = $1 AND order_id = $2 AND state = 'MISSING')::int AS missing_bags`,
        [vendorId, id, ADVANCEABLE_UNIT_STATES]
      )
      const { garments, missing_garments: missingGarments, bags, missing_bags: missingBags } = rows[0]
      // A garment or bag that is MISSING can never be waved through — it has to be found or resolved first.
      if (missingGarments > 0 || missingBags > 0) {
        return fail(`${missingGarments + missingBags} item(s) are marked missing — find or resolve them before marking the order ready.`, 'ASSEMBLY_INCOMPLETE', 409)
      }
      if (garments > 0 || bags > 0) {
        if (!extra.allowIncomplete) {
          const parts = [garments > 0 && `${garments} garment(s) have not reached assembly yet`, bags > 0 && `${bags} bag(s) are still at intake`].filter(Boolean)
          return fail(`${parts.join(' and ')} — scan them through processing first, or mark the order ready anyway.`, 'ASSEMBLY_INCOMPLETE', 409)
        }
        advanced = { garments, bags }
      }
    }
    if (target === 'DELIVERED' && order.paymentStatus !== 'PAID' && !extra.allowUnpaid) {
      return fail('This order still has an outstanding balance. Collect payment first.', 'PAYMENT_OUTSTANDING', 409)
    }
    const overrides = [advanced && 'tags advanced to match', target === 'DELIVERED' && order.paymentStatus !== 'PAID' && 'delivered with balance due'].filter(Boolean)
    const moved = await this._moveStatus(vendorId, id, order.status, target, actor, { note: overrides.length ? `Operator override: ${overrides.join('; ')}` : null })
    if (!moved) return fail('This order was changed by someone else. Reload and try again.', 'VERSION_CONFLICT', 409)
    if (advanced) {
      try { await this._advanceForReady(vendorId, actor, id) } catch (error) { logger.warn({ err: error.message, orderId: id }, 'Advancing tags for a ready order failed (order status was already updated)') }
    }
    if (target === 'DELIVERED') {
      await query(`UPDATE vendor_garment_units SET state = 'DELIVERED', updated_at = NOW() WHERE vendor_id = $1 AND order_id = $2 AND state IN ('ASSEMBLY','RACKED','DISPATCHED')`, [vendorId, id])
      await query(`UPDATE vendor_laundry_containers SET state = 'DELIVERED', delivered_at = NOW(), updated_at = NOW() WHERE vendor_id = $1 AND order_id = $2 AND state IN ('READY','DISPATCHED','PROCESSING')`, [vendorId, id])
      scheduleInvoiceForDeliveredOrder(id)
    }
    emitAudit('vendor_counter_order_transitioned', {
      actor_user_id: actor.userId, actor_role: actor.role, target_type: 'store_order', target_id: id,
      before: { status: order.status }, after: { status: target, ...(overrides.length ? { overrides } : {}) }, ip_address: actor.ip, user_agent: actor.userAgent,
    })
    return { success: true, order: await this.getOrder(vendorId, id) }
  }

  async cancel(vendorId, actor, id, reason) {
    const order = await this.getOrder(vendorId, id)
    if (!order) return fail('Order not found', 'NOT_FOUND', 404)
    if (['DELIVERED', 'CANCELLED'].includes(order.status)) return fail('This order can no longer be cancelled', 'INVALID_TRANSITION', 409)
    const why = String(reason || '').trim()
    if (why.length < 3) return fail('Give a reason for cancelling this order')
    if (!(await this._moveStatus(vendorId, id, order.status, 'CANCELLED', actor, { reason: why.slice(0, 500) }))) return fail('This order was changed by someone else. Reload and try again.', 'VERSION_CONFLICT', 409)
    await query(`UPDATE vendor_garment_units SET state = 'CANCELLED', updated_at = NOW() WHERE vendor_id = $1 AND order_id = $2 AND state NOT IN ('DELIVERED')`, [vendorId, id])
    await query(`UPDATE vendor_laundry_containers SET state = 'CANCELLED', updated_at = NOW() WHERE vendor_id = $1 AND order_id = $2 AND state NOT IN ('DELIVERED')`, [vendorId, id])
    emitAudit('vendor_counter_order_cancelled', {
      actor_user_id: actor.userId, actor_role: actor.role, target_type: 'store_order', target_id: id,
      before: { status: order.status }, after: { status: 'CANCELLED', reason: why }, ip_address: actor.ip, user_agent: actor.userAgent,
    })
    return { success: true, order: await this.getOrder(vendorId, id) }
  }

  async assign(vendorId, actor, id, { pickupRiderId, deliveryRiderId }) {
    const order = await this.getOrder(vendorId, id)
    if (!order) return fail('Order not found', 'NOT_FOUND', 404)
    const ids = [pickupRiderId, deliveryRiderId].filter(Boolean)
    if (ids.length) {
      const { rows } = await query(`SELECT id FROM vendor_employees WHERE vendor_id = $1 AND id = ANY($2::uuid[]) AND is_active = true`, [vendorId, ids])
      if (rows.length !== new Set(ids).size) return fail('That captain is not active on your team', 'NOT_FOUND', 404)
    }
    await query(
      `UPDATE store_orders SET pickup_rider_employee_id = COALESCE($3::uuid, pickup_rider_employee_id),
         delivery_rider_employee_id = COALESCE($4::uuid, delivery_rider_employee_id), version = version + 1, updated_at = NOW()
       WHERE id = $1 AND vendor_id = $2`,
      [id, vendorId, pickupRiderId || null, deliveryRiderId || null]
    )
    return { success: true, order: await this.getOrder(vendorId, id) }
  }

  async collectPayment(vendorId, actor, id, { amountPaise, mode, reference, cashRegister }) {
    const order = await this.getOrder(vendorId, id)
    if (!order) return fail('Order not found', 'NOT_FOUND', 404)
    if (order.status === 'CANCELLED') return fail('A cancelled order cannot take payment', 'ORDER_CLOSED', 409)
    const payMode = String(mode || '').toUpperCase()
    if (!PAYMENT_MODES.includes(payMode) || payMode === 'WALLET') return fail(`Payment mode must be one of ${PAYMENT_MODES.filter((m) => m !== 'WALLET').join(', ')}`)
    const amount = Math.round(Number(amountPaise))
    if (!Number.isFinite(amount) || amount <= 0) return fail('Enter an amount greater than zero')
    const outstanding = order.totalPaise - order.amountPaidPaise
    if (amount > outstanding) return fail(`Only ₹${(outstanding / 100).toFixed(2)} is outstanding on this order`, 'OVERPAYMENT')
    let cashShiftId = null
    if (payMode === 'CASH') {
      const shift = await this.cashShifts.findOpen(vendorId, cashRegister || 'Main counter')
      cashShiftId = shift?.id ?? null
    }
    await query(
      `INSERT INTO store_order_payments (store_order_id, vendor_id, amount_paise, mode, reference, cash_shift_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, vendorId, amount, payMode, reference ? String(reference).slice(0, 120) : null, cashShiftId, actor.userId]
    )
    await query('UPDATE store_orders SET amount_paid_paise = amount_paid_paise + $3, version = version + 1, updated_at = NOW() WHERE id = $1 AND vendor_id = $2', [id, vendorId, amount])
    await this.ledger.append(vendorId, actor, { customerUserId: order.customer.id, entryType: 'PAYMENT_CREDIT', creditPaise: amount, referenceType: 'store_order', referenceId: id, reason: `${payMode} payment for ${order.orderNumber}` }).catch(() => null)
    emitAudit('vendor_counter_order_payment', {
      actor_user_id: actor.userId, actor_role: actor.role, target_type: 'store_order', target_id: id,
      before: null, after: { amountPaise: amount, mode: payMode }, ip_address: actor.ip, user_agent: actor.userAgent,
    })
    return { success: true, order: await this.getOrder(vendorId, id), payments: await this.listPayments(vendorId, id) }
  }

  // ── Cross-order tag views ────────────────────────────────────────────────

  async listGarmentUnits(vendorId, { orderId, state, search, limit = 300 } = {}) {
    const params = [vendorId]
    const where = ['gu.vendor_id = $1']
    if (orderId) { params.push(orderId); where.push(`gu.order_id = $${params.length}`) }
    if (state) { params.push(String(state).toUpperCase()); where.push(`gu.state = $${params.length}`) }
    if (search) { params.push(`%${String(search).toLowerCase()}%`); where.push(`(lower(gu.active_tag_code) LIKE $${params.length} OR lower(COALESCE(gu.garment_name, gt.name, '')) LIKE $${params.length})`) }
    params.push(Math.min(Number(limit) || 300, 1000))
    const { rows } = await query(
      `SELECT gu.id, gu.order_id, gu.active_tag_code, gu.sequence, gu.store_line_index, gu.state, gu.location, gu.condition, gu.created_at, gu.updated_at,
              COALESCE(gu.garment_name, gt.name) AS garment_name, so.order_number, so.expected_delivery_date, so.items, cu.name AS customer_name, cu.phone AS customer_phone
       FROM vendor_garment_units gu
       LEFT JOIN garment_types gt ON gt.id = gu.garment_type_id
       LEFT JOIN store_orders so ON so.id = gu.order_id
       LEFT JOIN users cu ON cu.id = gu.customer_user_id
       WHERE ${where.join(' AND ')} ORDER BY gu.created_at DESC, gu.sequence LIMIT $${params.length}`,
      params
    )
    return rows.map((r) => ({
      id: r.id, orderId: r.order_id, orderNumber: r.order_number, tagCode: r.active_tag_code, sequence: r.sequence, itemIndex: r.store_line_index,
      garmentName: r.garment_name, serviceName: r.items?.[r.store_line_index]?.serviceName || '', state: r.state, location: r.location, condition: r.condition,
      customerName: r.customer_name || '', customerPhone: r.customer_phone || '',
      expectedDeliveryDate: dateOnly(r.expected_delivery_date), createdAt: r.created_at, updatedAt: r.updated_at,
    }))
  }

  async listContainers(vendorId, { orderId, state, limit = 300 } = {}) {
    const params = [vendorId]
    const where = ['c.vendor_id = $1']
    if (orderId) { params.push(orderId); where.push(`c.order_id = $${params.length}`) }
    if (state) { params.push(String(state).toUpperCase()); where.push(`c.state = $${params.length}`) }
    params.push(Math.min(Number(limit) || 300, 1000))
    const { rows } = await query(
      `SELECT c.id, c.order_id, c.tag_code, c.sequence, c.total_count, c.weight_kg, c.state, c.location, c.condition, c.created_at, c.updated_at, c.delivered_at,
              so.order_number, so.expected_delivery_date, cu.name AS customer_name, cu.phone AS customer_phone
       FROM vendor_laundry_containers c
       LEFT JOIN store_orders so ON so.id = c.order_id
       LEFT JOIN users cu ON cu.id = c.customer_user_id
       WHERE ${where.join(' AND ')} ORDER BY c.created_at DESC, c.sequence LIMIT $${params.length}`,
      params
    )
    return rows.map((r) => ({
      id: r.id, orderId: r.order_id, orderNumber: r.order_number, tagCode: r.tag_code, sequence: r.sequence, total: r.total_count,
      weightKg: r.weight_kg == null ? null : Number(r.weight_kg), state: r.state, location: r.location, condition: r.condition,
      customerName: r.customer_name || '', customerPhone: r.customer_phone || '',
      expectedDeliveryDate: dateOnly(r.expected_delivery_date),
      createdAt: r.created_at, updatedAt: r.updated_at, deliveredAt: r.delivered_at,
    }))
  }
}
