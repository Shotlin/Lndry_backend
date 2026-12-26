import { query, getClient } from '../../config/database.js'
import { VENDOR_TYPES } from '../vendors/vendor-tier.js'

/**
 * Service speeds (Regular, Premium Express, …).
 *
 * The admin creates them. Each laundry may switch a non-default speed off or
 * charge its own percentage. The admin can also switch a speed off, or give it other delivery
 * times, for one vendor type (`vendorTypeRules`). Everything that shows or bills a speed — the
 * admin dashboard, the vendor app, the customer app and re-evaluation — reads
 * it from here, so a newly added speed appears everywhere without an app change.
 *
 * Bodies are validated here (the app's AJV strips undeclared fields).
 */

const fail = (message, code = 'VALIDATION_ERROR', statusCode = 400) => ({ statusCode, message, code })

const isFee = (v) => Number.isInteger(v) && v >= 0 && v <= 10000000
// 10000 bps = 100%.
const isPercent = (v) => Number.isInteger(v) && v >= 0 && v <= 50000

// `feePaise` stays 0 for a percentage so that older apps never show a wrong rupee amount.
const toDto = (r) => ({
  id: r.id,
  name: r.name,
  description: r.description,
  feeType: r.fee_type || 'FLAT',
  feePaise: r.fee_type === 'PERCENT' ? 0 : r.fee_paise,
  percentBps: r.fee_type === 'PERCENT' ? r.surcharge_bps : 0,
  surchargeBps: 0,
  turnaroundHours: r.turnaround_hours,
  turnaroundMinHours: r.turnaround_min_hours,
  shoeTurnaroundHours: r.shoe_turnaround_hours,
  shoeTurnaroundMinHours: r.shoe_turnaround_min_hours,
  appliesToPiece: r.applies_to_piece,
  appliesToWeight: r.applies_to_weight,
  isDefault: r.is_default,
  isActive: r.is_active,
  sortOrder: r.sort_order,
})

const toAdminDto = (r) => ({ ...toDto(r), vendorTypeRules: r.vendor_type_rules || {} })

/** Rows joined with `vendor_type`: the admin's times for that type laid over the speed's own. */
function withTypeTimes(r) {
  const rule = r.vendor_type_rules?.[r.vendor_type]
  if (!rule) return r
  // A range is replaced as a whole: "6 hours" must not keep the lower end of "8–24 hours".
  return {
    ...r,
    ...(rule.turnaroundHours ? { turnaround_hours: rule.turnaroundHours, turnaround_min_hours: rule.turnaroundMinHours ?? null } : {}),
    ...(rule.shoeTurnaroundHours ? { shoe_turnaround_hours: rule.shoeTurnaroundHours, shoe_turnaround_min_hours: rule.shoeTurnaroundMinHours ?? null } : {}),
  }
}

/** The normal speed is always available, whatever the rules say. */
const offeredToType = (r) => r.is_default || r.vendor_type_rules?.[r.vendor_type]?.enabled !== false

const SHOES = /\b(shoes?|sneakers?|boots?|sandals?|slippers?|loafers?|heels?)\b/i

const FIELDS = {
  name: 'name',
  description: 'description',
  feePaise: 'fee_paise',
  feeType: 'fee_type',
  percentBps: 'surcharge_bps',
  shoeTurnaroundHours: 'shoe_turnaround_hours',
  turnaroundMinHours: 'turnaround_min_hours',
  shoeTurnaroundMinHours: 'shoe_turnaround_min_hours',
  turnaroundHours: 'turnaround_hours',
  appliesToPiece: 'applies_to_piece',
  appliesToWeight: 'applies_to_weight',
  isActive: 'is_active',
  sortOrder: 'sort_order',
  vendorTypeRules: 'vendor_type_rules',
}

const isHours = (v) => Number.isInteger(v) && v > 0 && v <= 720

function validateTypeRules(rules) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw fail('Vendor type settings are not valid')
  const out = {}
  for (const [type, rule] of Object.entries(rules)) {
    if (!VENDOR_TYPES.includes(type)) throw fail(`Unknown vendor type: ${type}`)
    const clean = {}
    if (rule?.enabled === false) clean.enabled = false
    else if (rule?.enabled !== undefined && rule.enabled !== true) throw fail('enabled must be true or false')
    for (const [min, max] of [['turnaroundMinHours', 'turnaroundHours'], ['shoeTurnaroundMinHours', 'shoeTurnaroundHours']]) {
      for (const key of [min, max]) {
        if (rule?.[key] == null) continue
        if (!isHours(rule[key])) throw fail('Delivery time must be 1 to 720 hours')
        clean[key] = rule[key]
      }
      if (clean[min] && !(clean[max] >= clean[min])) throw fail('Delivery time needs a "to" that is not less than its "from"')
    }
    if (Object.keys(clean).length > 0) out[type] = clean
  }
  return out
}

function validate(body, { partial }) {
  const out = {}
  for (const [key, column] of Object.entries(FIELDS)) {
    if (body?.[key] === undefined) continue
    let value = body[key]
    if (key === 'name') {
      value = typeof value === 'string' ? value.trim() : ''
      if (!value || value.length > 60) throw fail('Name is required (up to 60 characters)')
    } else if (key === 'description') {
      if (value !== null && (typeof value !== 'string' || value.length > 200)) throw fail('Description can be up to 200 characters')
      value = value?.trim() || null
    } else if (key === 'feePaise') {
      if (!isFee(value)) throw fail('Fee must be between ₹0 and ₹100000')
    } else if (key === 'feeType') {
      if (value !== 'FLAT' && value !== 'PERCENT') throw fail('Fee type must be FLAT or PERCENT')
    } else if (key === 'percentBps') {
      if (!isPercent(value)) throw fail('Percentage must be between 0% and 500%')
    } else if (['turnaroundHours', 'shoeTurnaroundHours', 'turnaroundMinHours', 'shoeTurnaroundMinHours'].includes(key)) {
      if (value !== null && !isHours(value)) throw fail('Delivery time must be 1 to 720 hours')
    } else if (key === 'vendorTypeRules') {
      value = validateTypeRules(value)
    } else if (key === 'sortOrder') {
      if (!Number.isInteger(value)) throw fail('Order must be a whole number')
    } else if (typeof value !== 'boolean') {
      throw fail(`${key} must be true or false`)
    }
    out[column] = value
  }
  if (!partial && out.name === undefined) throw fail('Name is required (up to 60 characters)')
  if (partial && Object.keys(out).length === 0) throw fail('Nothing to change')
  return out
}

const asConflict = (err) => {
  if (err.code === '23505') return fail('A service with this name already exists', 'SPEED_EXISTS', 409)
  return err
}

export class ServiceSpeedsService {
  /** Admin: every speed, including switched-off ones. */
  async listAll() {
    const { rows } = await query(`SELECT * FROM service_speeds ORDER BY is_default DESC, sort_order, created_at`)
    return rows.map(toAdminDto)
  }

  async create(body) {
    const data = validate(body, { partial: false })
    const cols = Object.keys(data)
    try {
      const { rows } = await query(
        `INSERT INTO service_speeds (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
        cols.map((c) => data[c])
      )
      return toAdminDto(rows[0])
    } catch (err) {
      throw asConflict(err)
    }
  }

  async update(id, body) {
    const data = validate(body, { partial: true })
    const { rows: found } = await query(`SELECT * FROM service_speeds WHERE id = $1`, [id])
    if (!found[0]) throw fail('Service not found', 'SPEED_NOT_FOUND', 404)
    if (found[0].is_default && (data.fee_paise > 0 || data.surcharge_bps > 0 || data.fee_type === 'PERCENT' || data.is_active === false || data.applies_to_piece === false || data.applies_to_weight === false
      || Object.values(data.vendor_type_rules || {}).some((rule) => rule.enabled === false))) {
      throw fail('The normal service is always available and free', 'DEFAULT_SPEED_LOCKED')
    }
    const cols = Object.keys(data)
    try {
      const { rows } = await query(
        `UPDATE service_speeds SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [id, ...cols.map((c) => data[c])]
      )
      return toAdminDto(rows[0])
    } catch (err) {
      throw asConflict(err)
    }
  }

  /** Old orders keep their snapshot, so "delete" only switches the speed off. */
  async deactivate(id) {
    return this.update(id, { isActive: false })
  }

  /**
   * Vendor settings screen: active express types with this laundry's own choice.
   * A laundry with no choice yet follows the admin's "express pickup available" switch.
   */
  async listForVendorSettings(vendorId, client = null) {
    const run = client ? client.query.bind(client) : query
    const { rows } = await run(
      `SELECT s.*, v.enabled AS vendor_enabled, v.fee_paise AS vendor_fee,
              v.fee_type AS vendor_fee_type, v.surcharge_bps AS vendor_bps,
              ven.vendor_type, COALESCE(ven.express_pickup_available, false) AS vendor_default_on
         FROM service_speeds s
         LEFT JOIN vendor_service_speeds v ON v.speed_id = s.id AND v.vendor_id = $1
         LEFT JOIN vendors ven ON ven.id = $1
        WHERE s.is_active
        ORDER BY s.is_default DESC, s.sort_order, s.created_at`,
      [vendorId]
    )
    return rows.filter(offeredToType).map(withTypeTimes).map((r) => {
      const own = r.is_default ? null : r.vendor_fee_type
      return {
        ...toDto({
          ...r,
          fee_type: r.is_default ? 'FLAT' : (own ?? r.fee_type),
          fee_paise: r.is_default ? 0 : own === 'FLAT' ? r.vendor_fee : r.fee_paise,
          surcharge_bps: own === 'PERCENT' ? r.vendor_bps : r.surcharge_bps,
        }),
        defaultFeeType: r.fee_type || 'FLAT',
        defaultFeePaise: r.fee_paise,
        defaultPercentBps: r.surcharge_bps,
        customFeeType: own,
        customFeePaise: own === 'FLAT' ? r.vendor_fee : null,
        enabled: r.is_default ? true : (r.vendor_enabled ?? r.vendor_default_on),
      }
    })
  }

  /** What a laundry actually offers, at its own prices. Used for billing and by customers. */
  async listEffective(vendorId = null, client = null) {
    const all = await this.listForVendorSettings(vendorId, client)
    return all
      .filter((s) => s.enabled)
      .map(({ defaultFeeType: _t, defaultFeePaise: _d, defaultPercentBps: _p, customFeeType: _f, customFeePaise: _c, enabled: _e, isActive: _a, ...speed }) => speed)
  }

  /**
   * How long each billed line takes at this laundry, from the speed it was sorted into. Read when
   * the bill is shown, and by id, so a speed switched off since the bill was made still has a time.
   */
  async withDeliveryTimes(vendorId, lines) {
    const ids = [...new Set((lines || []).map((l) => l.service_speed_id).filter(Boolean))]
    if (ids.length === 0) return lines
    const { rows } = await query(
      `SELECT s.*, (SELECT vendor_type FROM vendors WHERE id = $2) AS vendor_type FROM service_speeds s WHERE s.id = ANY($1::uuid[])`,
      [ids, vendorId]
    )
    const byId = new Map(rows.map((r) => [r.id, withTypeTimes(r)]))
    return lines.map((l) => {
      const speed = byId.get(l.service_speed_id)
      if (!speed) return l
      // Shoes take longer. Never promise them the time for clothes.
      const shoe = SHOES.test(l.proposed_name || l.previous_name || '')
      return {
        ...l,
        turnaround_hours: shoe ? speed.shoe_turnaround_hours : speed.turnaround_hours,
        turnaround_min_hours: shoe ? speed.shoe_turnaround_min_hours : speed.turnaround_min_hours,
      }
    })
  }

  /**
   * `enabled`, and/or this laundry's own price: `feePaise` (flat) or `percentBps`.
   * Sending either as null goes back to the admin's price.
   */
  async saveVendorSetting(vendorId, speedId, body) {
    const { enabled, feePaise, percentBps } = body || {}
    if (enabled === undefined && feePaise === undefined && percentBps === undefined) throw fail('Nothing to change')
    if (enabled !== undefined && typeof enabled !== 'boolean') throw fail('enabled must be true or false')
    if (feePaise != null && !isFee(feePaise)) throw fail('Fee must be between ₹0 and ₹100000')
    if (percentBps != null && !isPercent(percentBps)) throw fail('Percentage must be between 0% and 500%')
    const price = percentBps != null ? ['PERCENT', null, percentBps]
      : feePaise != null ? ['FLAT', feePaise, null]
        : feePaise === null || percentBps === null ? [null, null, null] : null

    const client = await getClient()
    try {
      await client.query('BEGIN')
      const { rows } = await client.query(
        `SELECT is_default, vendor_type_rules, (SELECT vendor_type FROM vendors WHERE id = $2) AS vendor_type
           FROM service_speeds WHERE id = $1 AND is_active`, [speedId, vendorId])
      if (!rows[0] || !offeredToType(rows[0])) throw fail('Service not found', 'SPEED_NOT_FOUND', 404)
      if (rows[0].is_default) throw fail('The normal service is always available and free', 'DEFAULT_SPEED_LOCKED')

      await client.query(
        `INSERT INTO vendor_service_speeds (vendor_id, speed_id, enabled)
         VALUES ($1, $2, COALESCE((SELECT express_pickup_available FROM vendors WHERE id = $1), false))
         ON CONFLICT DO NOTHING`,
        [vendorId, speedId]
      )
      if (enabled !== undefined) {
        await client.query(`UPDATE vendor_service_speeds SET enabled = $3, updated_at = NOW() WHERE vendor_id = $1 AND speed_id = $2`, [vendorId, speedId, enabled])
      }
      if (price) {
        await client.query(`UPDATE vendor_service_speeds SET fee_type = $3, fee_paise = $4, surcharge_bps = $5, updated_at = NOW() WHERE vendor_id = $1 AND speed_id = $2`, [vendorId, speedId, ...price])
      }
      const all = await this.listForVendorSettings(vendorId, client)
      await client.query('COMMIT')
      return all.find((s) => s.id === speedId)
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }
  }
}
