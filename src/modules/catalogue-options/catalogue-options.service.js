import slugify from 'slugify'
import { getClient, query } from '../../config/database.js'
import { env } from '../../config/env.js'
import { emit as emitAudit } from '../../utils/audit-log.js'
import { cacheDeletePattern } from '../../utils/cache.js'
import { cleanName, itemName } from './item-name.js'

const bad = (message, code = 'VALIDATION_ERROR', statusCode = 400) => ({ statusCode, message, code })
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The three lists an admin manages and a laundry picks from. */
const KINDS = {
  services: { table: 'service_types', label: 'Service name', max: 60 },
  units: { table: 'billing_units', label: 'Unit name', max: 20 },
  categories: { table: 'service_categories', label: 'Category name', max: 80 },
}

const slugOf = (name) => `${slugify(name, { lower: true, strict: true }) || 'item'}-${Math.random().toString(36).slice(2, 8)}`

export class CatalogueOptionsService {
  // ── Laundry side ──

  /** Everything the "New item" form needs. Shared entries win over a laundry's own of the same name. */
  async forVendor(vendor) {
    const id = [vendor.id]
    const [garments, categories, services, units, prices] = await Promise.all([
      // "Wash & Fold" in the laundry category is a service sold by weight, not a garment.
      query(
        `SELECT DISTINCT ON (lower(COALESCE(g.garment_name, g.name)), g.category_id)
                COALESCE(g.garment_name, g.name) AS name, g.category_id, g.unit
           FROM garment_types g
           JOIN service_categories c ON c.id = g.category_id AND c.is_active AND (c.created_by_vendor_id IS NULL OR c.created_by_vendor_id = $1)
           LEFT JOIN service_types s ON s.id = g.service_type_id
          WHERE g.is_active
            AND COALESCE(position(lower(s.name) IN lower(COALESCE(g.garment_name, g.name))), 0) = 0
          ORDER BY lower(COALESCE(g.garment_name, g.name)), g.category_id, g.created_by_vendor_id NULLS FIRST, g.created_at`, id),
      query(
        `SELECT DISTINCT ON (lower(name)) id, name, sort_order FROM service_categories
          WHERE is_active AND (created_by_vendor_id IS NULL OR created_by_vendor_id = $1)
          ORDER BY lower(name), created_by_vendor_id NULLS FIRST`, id),
      query(
        `SELECT DISTINCT ON (lower(name)) id, name, sort_order FROM service_types
          WHERE is_active AND (created_by_vendor_id IS NULL OR created_by_vendor_id = $1)
          ORDER BY lower(name), created_by_vendor_id NULLS FIRST`, id),
      query(
        `SELECT DISTINCT ON (code) code, name, sort_order FROM billing_units
          WHERE is_active AND (created_by_vendor_id IS NULL OR created_by_vendor_id = $1)
          ORDER BY code, created_by_vendor_id NULLS FIRST`, id),
      query(
        `SELECT COALESCE(g.garment_name, g.name) AS garment, g.category_id, g.service_type_id, g.unit, r.rate_paise
           FROM vendor_service_rates r
           JOIN vendor_services v ON v.id = r.vendor_service_id AND v.deleted_at IS NULL
           JOIN garment_types g ON g.id = r.garment_type_id AND g.is_active
          WHERE v.vendor_id = $1 AND r.is_active AND r.rate_paise > 0`, id),
    ])
    const sorted = (rows) => rows
      .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))
      .map(({ sort_order: _, ...row }) => row)
    return {
      can_add: vendor.can_add_garments === true,
      garments: garments.rows,
      // The service has its own box, so "Men's Wear Dry Cleaning" is offered as "Men's Wear".
      categories: sorted(categories.rows).map((c) => ({ ...c, label: c.name.replace(/\s*[-–]?\s*dry clean(ing)?$/i, '') || c.name })),
      services: sorted(services.rows),
      units: sorted(units.rows),
      prices: prices.rows,
    }
  }

  /**
   * Prices garment + category + service + unit for one laundry. Each part is an existing entry or
   * a new name; a new category, service or unit stays private to the laundry. The same item again
   * only changes its price.
   */
  async addItem(vendor, body, userId) {
    if (!vendor.can_add_garments) {
      throw bad('Adding new items is not enabled for your laundry. Ask LNDRY admin to turn it on.', 'ADD_GARMENT_NOT_ALLOWED', 403)
    }
    const data = body || {}
    const garment = cleanName(data.garment_name, 'Garment name')
    const ratePaise = data.rate_paise
    if (!Number.isInteger(ratePaise) || ratePaise <= 0 || ratePaise > 10000000) throw bad('Enter a price between ₹0.01 and ₹1,00,000')
    const imageUrl = this._ownImage(data.image_url)

    const client = await getClient()
    try {
      await client.query('BEGIN')
      // Two taps, or two staff members, must not create the same entry twice.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`vendor-items:${vendor.id}`])
      const category = await this._pick(client, 'categories', vendor.id, data.category_id, data.category_name)
      const service = await this._pick(client, 'services', vendor.id, data.service_type_id, data.service_name)
      const unit = await this._pick(client, 'units', vendor.id, data.unit, data.unit_name)
      const vendorServiceId = await this._vendorService(client, vendor.id, category)

      const name = itemName(garment, service.name, category.name)
      // An item in a shared category is shared once added, whichever laundry added it.
      const found = await client.query(
        `SELECT id, name FROM garment_types
          WHERE category_id = $1 AND is_active AND lower(unit) = $2
            AND ((service_type_id = $3 AND lower(COALESCE(garment_name, name)) = lower($4))
              OR (service_type_id IS NULL AND lower(name) = lower($5)))
          ORDER BY created_by_vendor_id NULLS FIRST, created_at LIMIT 1`,
        [category.id, unit.code, service.id, garment, name])
      let item = found.rows[0]
      if (!item) {
        // No photo taken: the same garment under another service may already have a picture.
        const picture = imageUrl || (await client.query(
          `SELECT images->>0 AS url FROM garment_types
            WHERE category_id = $1 AND lower(COALESCE(garment_name, name)) = lower($2) AND images->>0 IS NOT NULL
            ORDER BY created_by_vendor_id NULLS FIRST LIMIT 1`, [category.id, garment])).rows[0]?.url
        item = (await client.query(
          `INSERT INTO garment_types (name, garment_name, slug, unit, category_id, service_type_id, is_active, created_by_vendor_id, images)
           VALUES ($1, $2, $3, $4, $5, $6, true, $7, $8::jsonb) RETURNING id, name`,
          [name, garment, slugOf(name), unit.code, category.id, service.id, vendor.id, JSON.stringify(picture ? [picture] : [])])).rows[0]
      }
      await client.query(
        `INSERT INTO vendor_service_rates (vendor_service_id, garment_type_id, rate_paise, is_active) VALUES ($1, $2, $3, true)
         ON CONFLICT (vendor_service_id, garment_type_id) DO UPDATE SET rate_paise = $3, is_active = true, updated_at = NOW()`,
        [vendorServiceId, item.id, ratePaise])
      await client.query('COMMIT')
      emitAudit('vendor_garment_added', {
        actor_user_id: userId ?? null, actor_role: 'VENDOR', target_type: 'vendor', target_id: vendor.id,
        after: { garment_type_id: item.id, name: item.name, unit: unit.code, rate_paise: ratePaise },
      })
      return { garment_type_id: item.id, name: item.name, unit: unit.code, rate_paise: ratePaise, vendor_service_id: vendorServiceId }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  /** Only pictures uploaded through our own server. */
  _ownImage(value) {
    if (!value) return null
    const url = String(value)
    const ours = url.startsWith(`${env.MEDIA_PUBLIC_URL.replace(/\/$/, '')}/`) || url.startsWith('https://res.cloudinary.com/')
    if (url.length > 500 || !ours) throw bad('Upload the photo again')
    return url
  }

  /** The chosen entry (an id, or a code for units), or the one called [name], created when it is new. */
  async _pick(client, kind, vendorId, chosen, name) {
    const { table, label, max } = KINDS[kind]
    const thing = label.replace(' name', '').toLowerCase()
    const isUnit = kind === 'units'
    const columns = isUnit ? 'id, code, name, is_active' : 'id, name, is_active'
    const visible = '(created_by_vendor_id IS NULL OR created_by_vendor_id = $2)'

    if (chosen) {
      const row = !isUnit && !UUID_RE.test(chosen) ? null : (await client.query(
        `SELECT ${columns} FROM ${table} WHERE ${isUnit ? 'code' : 'id'} = $1 AND ${visible} AND is_active
          ORDER BY created_by_vendor_id NULLS FIRST LIMIT 1`,
        [isUnit ? String(chosen).toLowerCase() : chosen, vendorId])).rows[0]
      if (!row) throw bad(`Pick the ${thing} again. It is no longer available.`)
      return row
    }

    if (!name) throw bad(`Pick a ${thing}`)
    const clean = cleanName(name, label, { max })
    const existing = (await client.query(
      `SELECT ${columns} FROM ${table} WHERE (lower(name) = lower($1)${isUnit ? ' OR code = lower($1)' : ''}) AND ${visible}
        ORDER BY is_active DESC, created_by_vendor_id NULLS FIRST LIMIT 1`, [clean, vendorId])).rows[0]
    if (existing && !existing.is_active) throw bad(`LNDRY has switched off "${existing.name}". Pick another ${thing}.`, 'SWITCHED_OFF', 409)
    if (existing) return existing
    return this._insert(client, kind, clean, vendorId)
  }

  async _insert(db, kind, name, vendorId = null) {
    const sql = {
      services: ['INSERT INTO service_types (name, created_by_vendor_id) VALUES ($1, $2) RETURNING id, name, is_active', [name, vendorId]],
      units: ['INSERT INTO billing_units (name, created_by_vendor_id, code) VALUES ($1, $2, $3) RETURNING id, code, name, is_active', [name, vendorId, name.toLowerCase()]],
      categories: ['INSERT INTO service_categories (name, created_by_vendor_id, slug, sort_order, is_active) VALUES ($1, $2, $3, 100, true) RETURNING id, name, is_active', [name, vendorId, slugOf(name)]],
    }[kind]
    return (await db.query(...sql)).rows[0]
  }

  /** The laundry's own entry for a category. Opening one never switches on that category's other items. */
  async _vendorService(client, vendorId, category) {
    const { rows: [mine] } = await client.query(
      'SELECT id, name, is_available, approval_status, deleted_at FROM vendor_services WHERE vendor_id = $1 AND category_id = $2 FOR UPDATE', [vendorId, category.id])
    if (mine && !mine.deleted_at) {
      if (mine.is_available === false) throw bad(`"${mine.name || category.name}" is switched off in your Services. Switch it on first.`, 'SERVICE_OFF', 409)
      if (mine.approval_status !== 'APPROVED') throw bad(`"${mine.name || category.name}" is not approved by LNDRY yet.`, 'SERVICE_NOT_APPROVED', 409)
      return mine.id
    }
    if (mine) {
      await client.query('UPDATE vendor_service_rates SET is_active = false, updated_at = NOW() WHERE vendor_service_id = $1', [mine.id])
      await client.query(
        `UPDATE vendor_services SET deleted_at = NULL, is_available = true, status = 'PUBLISHED', approval_status = 'APPROVED',
                approved_at = NOW(), rejection_reason = NULL, updated_at = NOW() WHERE id = $1`, [mine.id])
      return mine.id
    }
    return (await client.query(
      `INSERT INTO vendor_services (vendor_id, category_id, name, status, is_available, approval_status, approved_at)
       VALUES ($1, $2, $3, 'PUBLISHED', true, 'APPROVED', NOW()) RETURNING id`, [vendorId, category.id, category.name])).rows[0].id
  }

  // ── Admin side ──

  /** Shared services and units, plus everything laundries added themselves (categories included). */
  async listAll() {
    const list = (table, extra, where = '') => query(
      `SELECT t.id, t.name, ${extra} t.is_active, t.sort_order, v.name AS vendor_name
         FROM ${table} t LEFT JOIN vendors v ON v.id = t.created_by_vendor_id ${where}
        ORDER BY (t.created_by_vendor_id IS NOT NULL), t.sort_order, t.name`)
    const [services, units, categories] = await Promise.all([
      list('service_types', ''),
      list('billing_units', 't.code,'),
      list('service_categories', '', 'WHERE t.created_by_vendor_id IS NOT NULL'),
    ])
    return { services: services.rows, units: units.rows, vendor_categories: categories.rows }
  }

  async create(kind, body, adminUserId) {
    const { label, max } = KINDS[kind]
    const row = await this._insert({ query }, kind, cleanName(body?.name, label, { max }))
    await this._changed(`catalogue_${kind}_created`, row, adminUserId)
    return row
  }

  /** Rename (not units), or switch off for new items. Prices already set keep working. */
  async update(kind, id, body, adminUserId) {
    const { table, label, max } = KINDS[kind]
    const name = body?.name === undefined ? null : cleanName(body.name, label, { max })
    const active = typeof body?.is_active === 'boolean' ? body.is_active : null
    if (name === null && active === null) throw bad('Nothing to change')
    // Items and past bills store the unit's own word, so a new name would not match them.
    if (name !== null && kind === 'units') throw bad('A unit cannot be renamed. Switch it off and add a new one.')
    const { rows: [before] } = await query(`SELECT name FROM ${table} WHERE id = $1`, [id])
    if (!before) throw bad('Not found', 'NOT_FOUND', 404)
    const { rows: [row] } = await query(
      `UPDATE ${table} SET name = COALESCE($2, name), is_active = COALESCE($3, is_active), updated_at = NOW()
        WHERE id = $1 RETURNING id, name, is_active`, [id, name, active])
    if (kind === 'services' && row.name !== before.name) {
      // "Shirt (Starch)" follows its service. Bills already made keep the name they were made with.
      await query(
        `UPDATE garment_types SET name = garment_name || ' (' || $2::text || ')', updated_at = NOW()
          WHERE service_type_id = $1 AND name = garment_name || ' (' || $3::text || ')'`, [id, row.name, before.name])
    }
    await this._changed(`catalogue_${kind}_updated`, row, adminUserId)
    return row
  }

  async _changed(event, row, adminUserId) {
    emitAudit(event, { actor_user_id: adminUserId ?? null, actor_role: 'ADMIN', target_type: 'catalogue', target_id: row.id, after: row })
    await Promise.all([cacheDeletePattern('categories:*'), cacheDeletePattern('garment_rates:*')])
  }
}

/** The stored name for an admin's item: garment, service and category put together. */
export async function describeItem({ garment, serviceTypeId, categoryId }) {
  const { rows: [row] } = await query(
    'SELECT (SELECT name FROM service_types WHERE id = $1) AS service, (SELECT name FROM service_categories WHERE id = $2) AS category',
    [serviceTypeId || null, categoryId || null])
  return itemName(garment, row?.service, row?.category)
}
