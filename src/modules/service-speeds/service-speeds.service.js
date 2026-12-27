import { query, getClient } from '../../config/database.js'
import { emit as emitAudit } from '../../utils/audit-log.js'
import { VENDOR_TYPES } from '../vendors/vendor-tier.js'

/**
 * Service speeds (Regular, Premium Express, …).
 *
 * The admin creates them, for every laundry or for one only (`vendor_id`), and sets price and
 * delivery times: per service, per vendor type (`vendorTypeRules`) and per vendor
 * (`saveForVendor`), the closest one winning. A laundry itself only switches a service it was
 * given on or off. Everything that shows or bills a speed — the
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

/** A range is replaced as a whole: "6 hours" must not keep the lower end of "8–24 hours". */
const layTimes = (r, { max, min, shoeMax, shoeMin }) => ({
  ...r,
  ...(max ? { turnaround_hours: max, turnaround_min_hours: min ?? null } : {}),
  ...(shoeMax ? { shoe_turnaround_hours: shoeMax, shoe_turnaround_min_hours: shoeMin ?? null } : {}),
})

/** Rows joined with `vendor_type` and the vendor's own `v_*` times: service, then type, then vendor. */
function withOwnTimes(r) {
  const rule = r.vendor_type_rules?.[r.vendor_type] || {}
  const typed = layTimes(r, { max: rule.turnaroundHours, min: rule.turnaroundMinHours, shoeMax: rule.shoeTurnaroundHours, shoeMin: rule.shoeTurnaroundMinHours })
  return layTimes(typed, { max: r.v_hours, min: r.v_min_hours, shoeMax: r.v_shoe_hours, shoeMin: r.v_shoe_min_hours })
}

const OWN_TIMES = `v.turnaround_hours AS v_hours, v.turnaround_min_hours AS v_min_hours,
              v.shoe_turnaround_hours AS v_shoe_hours, v.shoe_turnaround_min_hours AS v_shoe_min_hours`

/** Is this vendor given the service? The normal one always; the admin's choice for the vendor beats its type's. */
const givenToVendor = (r) => r.is_default || (r.vendor_given ?? r.vendor_type_rules?.[r.vendor_type]?.enabled !== false)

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

const TIME_PAIRS = [['turnaroundMinHours', 'turnaroundHours'], ['shoeTurnaroundMinHours', 'shoeTurnaroundHours']]

function validateTypeRules(rules) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw fail('Vendor type settings are not valid')
  const out = {}
  for (const [type, rule] of Object.entries(rules)) {
    if (!VENDOR_TYPES.includes(type)) throw fail(`Unknown vendor type: ${type}`)
    const clean = {}
    if (rule?.enabled === false) clean.enabled = false
    else if (rule?.enabled !== undefined && rule.enabled !== true) throw fail('enabled must be true or false')
    for (const [min, max] of TIME_PAIRS) {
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

/** A lower end needs an upper end that is not less. */
function checkRanges(row) {
  for (const [min, max] of [['turnaround_min_hours', 'turnaround_hours'], ['shoe_turnaround_min_hours', 'shoe_turnaround_hours']]) {
    if (row[min] && !(row[max] >= row[min])) throw fail('Delivery time needs a "to" that is not less than its "from"')
  }
}

const asConflict = (err) => {
  if (err.code === '23505') return fail('A service with this name already exists', 'SPEED_EXISTS', 409)
  return err
}

export class ServiceSpeedsService {
  /** Admin: every shared speed, including switched-off ones. One vendor's own are on that vendor's page. */
  async listAll() {
    const { rows } = await query(`SELECT * FROM service_speeds WHERE vendor_id IS NULL ORDER BY is_default DESC, sort_order, created_at`)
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

  /** Every active service that could apply to a vendor, given to it or not, with its own choices laid over. */
  async _rowsForVendor(vendorId, client = null) {
    const run = client ? client.query.bind(client) : query
    const { rows } = await run(
      `SELECT s.*, v.enabled AS vendor_enabled, v.given AS vendor_given, v.fee_paise AS vendor_fee,
              v.fee_type AS vendor_fee_type, v.surcharge_bps AS vendor_bps, ${OWN_TIMES},
              ven.vendor_type, COALESCE(ven.express_pickup_available, false) AS vendor_default_on
         FROM service_speeds s
         LEFT JOIN vendor_service_speeds v ON v.speed_id = s.id AND v.vendor_id = $1
         LEFT JOIN vendors ven ON ven.id = $1
        WHERE s.is_active AND (s.vendor_id IS NULL OR s.vendor_id = $1)
        ORDER BY s.is_default DESC, s.sort_order, s.created_at`,
      [vendorId]
    )
    return rows
  }

  _toVendorDto(row) {
    const r = withOwnTimes(row)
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
  }

  /**
   * Vendor settings screen: the services this laundry was given, with its own on/off choice.
   * A laundry with no choice yet follows the admin's "express pickup available" switch.
   */
  async listForVendorSettings(vendorId, client = null) {
    const rows = await this._rowsForVendor(vendorId, client)
    return rows.filter(givenToVendor).map((r) => this._toVendorDto(r))
  }

  /** Admin, one vendor's page: every service, given or not, and what is set for this vendor only. */
  async listForAdminVendor(vendorId) {
    await this._requireVendor(vendorId)
    const rows = await this._rowsForVendor(vendorId)
    return rows.map((r) => ({
      ...this._toVendorDto(r),
      given: givenToVendor(r),
      onlyThisVendor: r.vendor_id !== null,
      ownTimes: { turnaroundHours: r.v_hours, turnaroundMinHours: r.v_min_hours, shoeTurnaroundHours: r.v_shoe_hours, shoeTurnaroundMinHours: r.v_shoe_min_hours },
      standardTimes: (({ turnaroundHours, turnaroundMinHours, shoeTurnaroundHours, shoeTurnaroundMinHours }) =>
        ({ turnaroundHours, turnaroundMinHours, shoeTurnaroundHours, shoeTurnaroundMinHours }))(
        toDto(withOwnTimes({ ...r, v_hours: null, v_shoe_hours: null }))),
    }))
  }

  async _requireVendor(vendorId) {
    const { rows } = await query(`SELECT 1 FROM vendors WHERE id = $1 AND deleted_at IS NULL`, [vendorId])
    if (!rows[0]) throw fail('Vendor not found', 'VENDOR_NOT_FOUND', 404)
  }

  /** Admin: a new service only this vendor has. It is on straight away. */
  async createForVendor(vendorId, body, adminUserId = null) {
    await this._requireVendor(vendorId)
    const data = validate({ ...body, vendorTypeRules: undefined, isActive: undefined }, { partial: false })
    checkRanges(data)
    const cols = [...Object.keys(data), 'vendor_id']
    const client = await getClient()
    let id
    try {
      await client.query('BEGIN')
      const taken = await client.query(`SELECT 1 FROM service_speeds WHERE is_active AND vendor_id IS NULL AND lower(name) = lower($1)`, [data.name])
      if (taken.rows[0]) throw fail('A shared service already has this name. Change that one for this vendor, or use another name.', 'SPEED_EXISTS', 409)
      const { rows } = await client.query(
        `INSERT INTO service_speeds (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
        [...Object.values(data), vendorId])
      id = rows[0].id
      await client.query(`INSERT INTO vendor_service_speeds (vendor_id, speed_id, enabled, given) VALUES ($1, $2, true, true)`, [vendorId, id])
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw asConflict(err)
    } finally {
      client.release()
    }
    return this._savedForVendor(vendorId, id, adminUserId)
  }

  /**
   * Admin: this vendor's own terms for one service. Everything is optional.
   *   given        may the vendor offer it (turning it on also switches it on for customers)
   *   enabled      the vendor's own on/off switch
   *   feeType + feePaise | percentBps, or feeType null for the standard price
   *   four times   a time and its lower end go together; null for the standard time
   * A service only this vendor has can also be renamed, and removed with `given: false`.
   */
  async saveForVendor(vendorId, speedId, body, adminUserId = null) {
    await this._requireVendor(vendorId)
    const { given, enabled, feeType, feePaise, percentBps, name, description } = body || {}
    for (const [key, value] of Object.entries({ given, enabled })) {
      if (value !== undefined && typeof value !== 'boolean') throw fail(`${key} must be true or false`)
    }
    const set = {}
    if (feeType === null) Object.assign(set, { fee_type: null, fee_paise: null, surcharge_bps: null })
    else if (feeType === 'FLAT') {
      if (!isFee(feePaise)) throw fail('Fee must be between ₹0 and ₹100000')
      Object.assign(set, { fee_type: 'FLAT', fee_paise: feePaise, surcharge_bps: null })
    } else if (feeType === 'PERCENT') {
      if (!isPercent(percentBps)) throw fail('Percentage must be between 0% and 500%')
      Object.assign(set, { fee_type: 'PERCENT', fee_paise: null, surcharge_bps: percentBps })
    } else if (feeType !== undefined || feePaise !== undefined || percentBps !== undefined) {
      throw fail('Fee type must be FLAT or PERCENT')
    }
    for (const [min, max] of TIME_PAIRS) {
      if (body?.[max] === undefined && body?.[min] === undefined) continue
      for (const key of [min, max]) {
        const value = body[key] ?? null
        if (value !== null && !isHours(value)) throw fail('Delivery time must be 1 to 720 hours')
        set[FIELDS[key]] = value
      }
    }
    checkRanges(set)
    if (given !== undefined) {
      set.given = given
      if (given && enabled === undefined) set.enabled = true
    }
    if (enabled !== undefined) set.enabled = enabled
    const rename = name !== undefined || description !== undefined ? validate({ name, description }, { partial: true }) : {}
    if (Object.keys(set).length === 0 && Object.keys(rename).length === 0) throw fail('Nothing to change')

    const client = await getClient()
    try {
      await client.query('BEGIN')
      const { rows: [speed] } = await client.query(
        `SELECT is_default, vendor_id FROM service_speeds WHERE id = $1 AND is_active AND (vendor_id IS NULL OR vendor_id = $2) FOR UPDATE`, [speedId, vendorId])
      if (!speed) throw fail('Service not found', 'SPEED_NOT_FOUND', 404)
      if (speed.is_default && (set.fee_type || given === false || enabled === false)) {
        throw fail('The normal service is always available and free', 'DEFAULT_SPEED_LOCKED')
      }
      if (Object.keys(rename).length > 0) {
        if (!speed.vendor_id) throw fail('This service is shared. Rename it under Express Types.', 'SPEED_SHARED')
        const cols = Object.keys(rename)
        await client.query(`UPDATE service_speeds SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = NOW() WHERE id = $1`, [speedId, ...Object.values(rename)])
      }
      if (Object.keys(set).length > 0) {
        await client.query(
          `INSERT INTO vendor_service_speeds (vendor_id, speed_id, enabled)
           VALUES ($1, $2, COALESCE((SELECT express_pickup_available FROM vendors WHERE id = $1), false)) ON CONFLICT DO NOTHING`, [vendorId, speedId])
        const cols = Object.keys(set)
        await client.query(
          `UPDATE vendor_service_speeds SET ${cols.map((c, i) => `${c} = $${i + 3}`).join(', ')}, updated_at = NOW() WHERE vendor_id = $1 AND speed_id = $2`,
          [vendorId, speedId, ...Object.values(set)])
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw asConflict(err)
    } finally {
      client.release()
    }
    return this._savedForVendor(vendorId, speedId, adminUserId)
  }

  async _savedForVendor(vendorId, speedId, adminUserId) {
    const speed = (await this.listForAdminVendor(vendorId)).find((s) => s.id === speedId)
    emitAudit('vendor_service_speed_saved', { actor_user_id: adminUserId, actor_role: 'ADMIN', target_type: 'vendor', target_id: vendorId, after: speed })
    return speed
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
      `SELECT s.*, (SELECT vendor_type FROM vendors WHERE id = $2) AS vendor_type, ${OWN_TIMES}
         FROM service_speeds s LEFT JOIN vendor_service_speeds v ON v.speed_id = s.id AND v.vendor_id = $2
        WHERE s.id = ANY($1::uuid[])`,
      [ids, vendorId]
    )
    const byId = new Map(rows.map((r) => [r.id, withOwnTimes(r)]))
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

  /** A laundry switches a service it was given on or off. Price and times are the admin's (`saveForVendor`). */
  async saveVendorSetting(vendorId, speedId, body) {
    const { enabled } = body || {}
    // Older vendor apps still have a "Change price" button.
    if (['feePaise', 'percentBps', 'feeType'].some((key) => body?.[key] !== undefined)) {
      throw fail('LNDRY sets the price of this service. Contact LNDRY to change it.', 'PRICE_SET_BY_ADMIN', 403)
    }
    if (enabled === undefined) throw fail('Nothing to change')
    if (typeof enabled !== 'boolean') throw fail('enabled must be true or false')

    const row = (await this._rowsForVendor(vendorId)).find((r) => r.id === speedId)
    if (!row || !givenToVendor(row)) throw fail('Service not found', 'SPEED_NOT_FOUND', 404)
    if (row.is_default) throw fail('The normal service is always available and free', 'DEFAULT_SPEED_LOCKED')
    await query(
      `INSERT INTO vendor_service_speeds (vendor_id, speed_id, enabled) VALUES ($1, $2, $3)
       ON CONFLICT (vendor_id, speed_id) DO UPDATE SET enabled = $3, updated_at = NOW()`,
      [vendorId, speedId, enabled]
    )
    return this._toVendorDto({ ...row, vendor_enabled: enabled })
  }
}
