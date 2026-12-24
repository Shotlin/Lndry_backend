import { query, getClient } from '../../config/database.js'

/**
 * Service speeds (Regular, Premium Express, …).
 *
 * The admin creates them. Each laundry may switch a non-default speed off or
 * charge its own percentage. Everything that shows or bills a speed — the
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
      if (value !== null && !(Number.isInteger(value) && value > 0 && value <= 720)) throw fail('Delivery time must be 1 to 720 hours')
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
    return rows.map(toDto)
  }

  async create(body) {
    const data = validate(body, { partial: false })
    const cols = Object.keys(data)
    try {
      const { rows } = await query(
        `INSERT INTO service_speeds (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
        cols.map((c) => data[c])
      )
      return toDto(rows[0])
    } catch (err) {
      throw asConflict(err)
    }
  }

  async update(id, body) {
    const data = validate(body, { partial: true })
    const { rows: found } = await query(`SELECT * FROM service_speeds WHERE id = $1`, [id])
    if (!found[0]) throw fail('Service not found', 'SPEED_NOT_FOUND', 404)
    if (found[0].is_default && (data.fee_paise > 0 || data.surcharge_bps > 0 || data.fee_type === 'PERCENT' || data.is_active === false || data.applies_to_piece === false || data.applies_to_weight === false)) {
      throw fail('The normal service is always available and free', 'DEFAULT_SPEED_LOCKED')
    }
    const cols = Object.keys(data)
    try {
      const { rows } = await query(
        `UPDATE service_speeds SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [id, ...cols.map((c) => data[c])]
      )
      return toDto(rows[0])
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
              COALESCE(ven.express_pickup_available, false) AS vendor_default_on
         FROM service_speeds s
         LEFT JOIN vendor_service_speeds v ON v.speed_id = s.id AND v.vendor_id = $1
         LEFT JOIN vendors ven ON ven.id = $1
        WHERE s.is_active
        ORDER BY s.is_default DESC, s.sort_order, s.created_at`,
      [vendorId]
    )
    return rows.map((r) => {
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
      const { rows } = await client.query(`SELECT is_default FROM service_speeds WHERE id = $1 AND is_active`, [speedId])
      if (!rows[0]) throw fail('Service not found', 'SPEED_NOT_FOUND', 404)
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
