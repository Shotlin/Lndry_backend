/**
 * New item = garment + category + service + unit. Real app, real migrated Postgres (skipped if
 * unreachable). Cleans up after itself.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/utils/audit-log.js', () => ({ emit: vi.fn(), emitInTx: vi.fn() }))

const { pool, query } = await import('../../src/config/database.js')

let dbUp = false
try {
  await query('SELECT garment_name FROM garment_types WHERE false')
  dbUp = true
} catch { /* skipped below */ }

const stamp = String(Date.now()).slice(-7)
const users = []
const vendors = []
let app, admin, shop, other, mens

const one = async (sql, params) => (await query(sql, params)).rows[0]
const user = async (n, role) => {
  const { id } = await one(`INSERT INTO users (phone, name, role) VALUES ($1, $2, $3) RETURNING id`, [`96${stamp}${n}`, `Item ${n}`, role])
  users.push(id)
  return id
}
const makeShop = async (n) => {
  const owner = await user(n, 'CUSTOMER')
  const { id } = await one(
    `INSERT INTO vendors (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, can_add_garments)
     VALUES ($1, $2, $3, '1 Road', 'Pune', 'MH', '411001', 18.5, 73.8, true) RETURNING id`, [`Item Shop ${n} ${stamp}`, `item-shop-${n}-${stamp}`, `I${n}${stamp}`])
  vendors.push(id)
  await query(`INSERT INTO vendor_employees (vendor_id, user_id, role, is_active) VALUES ($1, $2, 'VENDOR_OWNER', true)`, [id, owner])
  return { id, owner, token: app.jwt.sign({ id: owner, role: 'CUSTOMER', shopId: id }) }
}
const call = (method, url, token, payload) =>
  app.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload })
    .then((r) => ({ status: r.statusCode, body: r.json() }))
const options = async (s = shop) => (await call('GET', '/vendor/items/options', s.token)).body.data
const add = (body, s = shop) => call('POST', '/vendor/items', s.token, body)
const catalogue = async (s = shop) => (await call('GET', '/vendor/services/catalogue', s.token)).body.data
const serviceId = async (name) => (await options()).services.find((x) => x.name === name).id

describe.skipIf(!dbUp)('garment, category, service and unit (real database)', () => {
  beforeAll(async () => {
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    await app.ready()
    admin = app.jwt.sign({ id: await user(1, 'ADMIN'), role: 'ADMIN' })
    shop = await makeShop(2)
    other = await makeShop(3)
    mens = (await one(`SELECT id FROM service_categories WHERE slug = 'mens-wear-dry-cleaning'`)).id
  }, 60000)

  afterAll(async () => {
    await query('DELETE FROM order_lines WHERE order_id IN (SELECT id FROM orders WHERE vendor_id = ANY($1))', [vendors])
    await query('DELETE FROM orders WHERE vendor_id = ANY($1)', [vendors])
    const cats = (await query('SELECT id FROM service_categories WHERE created_by_vendor_id = ANY($1)', [vendors])).rows.map((r) => r.id)
    await query('DELETE FROM vendor_services WHERE vendor_id = ANY($1)', [vendors])
    await query('DELETE FROM garment_types WHERE created_by_vendor_id = ANY($1) OR name LIKE $2', [vendors, `%${stamp}%`])
    await query('DELETE FROM service_categories WHERE id = ANY($1)', [cats])
    await query('DELETE FROM service_types WHERE name LIKE $1', [`%${stamp}%`])
    await query('DELETE FROM billing_units WHERE name LIKE $1', [`%${stamp}%`])
    await query('DELETE FROM vendor_employees WHERE vendor_id = ANY($1)', [vendors])
    await query('DELETE FROM vendors WHERE id = ANY($1)', [vendors])
    await query('DELETE FROM users WHERE id = ANY($1)', [users])
    await app?.close()
    await pool.end()
  })

  it('offers every service and unit, short category names, and garments without the by-weight services', async () => {
    const o = await options()
    expect(o.can_add).toBe(true)
    expect(o.services.map((s) => s.name)).toEqual(expect.arrayContaining(['Wash & Fold', 'Wash & Steam Iron', 'Dry Clean', 'Steam Iron', 'Normal Wash & Steam Iron']))
    expect(o.units.map((u) => u.code)).toEqual(expect.arrayContaining(['piece', 'kg', 'pair', 'sqft', 'meter']))
    expect(o.categories.find((c) => c.id === mens)).toMatchObject({ name: "Men's Wear Dry Cleaning", label: "Men's Wear" })
    expect(o.garments).toContainEqual({ name: 'Jeans', category_id: mens, unit: 'piece' })
    expect(o.garments.some((g) => /wash & fold/i.test(g.name))).toBe(false)
  })

  it('sells one garment under two services at two prices, without switching on the rest of the category', async () => {
    const iron = await add({ garment_name: 'Jeans', category_id: mens, service_type_id: await serviceId('Steam Iron'), unit: 'piece', rate_paise: 1600 })
    const dry = await add({ garment_name: 'Jeans', category_id: mens, service_type_id: await serviceId('Dry Clean'), unit: 'piece', rate_paise: 11900 })
    expect([iron.status, dry.status]).toEqual([201, 201])
    expect((await catalogue()).map((r) => [r.garment_name, r.rate_paise])).toEqual(expect.arrayContaining([['Jeans', 11900], ['Jeans (Steam Iron)', 1600]]))
    expect(await catalogue()).toHaveLength(2)
    // Dry Clean reuses LNDRY's own Jeans; Steam Iron is its own item.
    const rows = (await query('SELECT id, created_by_vendor_id FROM garment_types WHERE id = ANY($1)', [[iron.body.data.garment_type_id, dry.body.data.garment_type_id]])).rows
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.id === dry.body.data.garment_type_id).created_by_vendor_id).toBeNull()
    expect((await options()).prices).toHaveLength(2)
  })

  it('a new service on a garment keeps the garment\'s picture', async () => {
    const picture = `https://img.example/${stamp}.webp`
    const before = (await one(`SELECT id, images FROM garment_types WHERE category_id = $1 AND name = 'Blazer' AND created_by_vendor_id IS NULL`, [mens]))
    await query('UPDATE garment_types SET images = $2 WHERE id = $1', [before.id, JSON.stringify([picture])])
    try {
      const made = await add({ garment_name: 'Blazer', category_id: mens, service_type_id: await serviceId('Steam Iron'), unit: 'piece', rate_paise: 4000 })
      expect((await catalogue()).find((r) => r.garment_type_id === made.body.data.garment_type_id).garment_image_url).toBe(picture)
      await query('UPDATE vendor_service_rates SET is_active = false WHERE garment_type_id = $1', [made.body.data.garment_type_id])
    } finally {
      await query('UPDATE garment_types SET images = $2 WHERE id = $1', [before.id, JSON.stringify(before.images)])
    }
  })

  it('prices both on one bill', async () => {
    const rows = await catalogue()
    const customer = await user(4, 'CUSTOMER')
    const order = await one(
      `INSERT INTO orders (order_number, user_id, items, subtotal, total_amount, delivery_address, vendor_id, status, booking_type, fee_breakdown)
       VALUES ($1, $2, '[]', 0, 0, '{}', $3, 'RECEIVED_AT_VENDOR', 'ASSISTED', '{}') RETURNING id`, [`IT${stamp}`, customer, shop.id])
    const res = await call('POST', `/vendor/orders/${order.id}/reconcile/preview`, shop.token, {
      full_bill: true, new_lines: rows.map((r) => ({ garment_type_id: r.garment_type_id, quantity: 2 })),
    })
    expect(res.status).toBe(200)
    expect(res.body.data.line_changes.map((l) => [l.proposed_name, l.proposed_total_paise])).toEqual(expect.arrayContaining([['Jeans', 23800], ['Jeans (Steam Iron)', 3200]]))
  })

  it('the same item again only changes its price', async () => {
    const again = await add({ garment_name: '  jeans ', category_id: mens, service_type_id: await serviceId('Steam Iron'), unit: 'piece', rate_paise: 2000 })
    expect(again.status).toBe(201)
    const rows = await catalogue()
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.garment_name === 'Jeans (Steam Iron)').rate_paise).toBe(2000)
  })

  const fresh = () => ({ garment_name: `Frock ${stamp}`, category_name: `Kids ${stamp}`, service_name: `Starch ${stamp}`, unit_name: `Set ${stamp}`, rate_paise: 5000 })

  it('creates a new category, service and unit that only this laundry sees', async () => {
    const [a, b] = await Promise.all([add(fresh()), add(fresh())])
    expect([a.status, b.status]).toEqual([201, 201])
    expect(a.body.data.garment_type_id).toBe(b.body.data.garment_type_id)
    expect(a.body.data).toMatchObject({ name: `Frock ${stamp} (Starch ${stamp})`, unit: `set ${stamp}` })

    const mine = JSON.stringify(await options())
    const theirs = JSON.stringify(await options(other))
    const publicCategories = JSON.stringify((await call('GET', '/service-categories')).body.data)
    const vendorCategories = JSON.stringify((await call('GET', '/vendor/categories', other.token)).body.data)
    for (const word of ['Frock', 'Kids', 'Starch', 'Set']) {
      expect(mine).toContain(`${word} ${stamp}`)
      for (const list of [theirs, publicCategories, vendorCategories]) expect(list).not.toContain(`${word} ${stamp}`)
    }
  })

  it('never reuses or accepts another laundry\'s private entries', async () => {
    const mine = await options()
    const kids = mine.categories.find((c) => c.name === `Kids ${stamp}`)
    expect((await add({ garment_name: 'Shirt', category_id: kids.id, service_type_id: mine.services[0].id, unit: 'piece', rate_paise: 100 }, other)).status).toBe(400)
    const ok = await add(fresh(), other)
    expect(ok.status).toBe(201)
    const ids = (await query('SELECT created_by_vendor_id FROM garment_types WHERE garment_name = $1', [`Frock ${stamp}`])).rows.map((r) => r.created_by_vendor_id)
    expect(ids.sort()).toEqual([shop.id, other.id].sort())
  })

  it('a unit the shop invented does not break the POS price sync', async () => {
    const { VendorPosCatalogueService } = await import('../../src/modules/vendor-pos-catalogue/vendor-pos-catalogue.service.js')
    await new VendorPosCatalogueService().sync(shop.id, { initial: true })
    expect((await one('SELECT unit FROM pos_garments WHERE vendor_id = $1 AND name LIKE $2', [shop.id, 'Frock%'])).unit).toBe('piece')
  })

  it('an item in a shared category is reused by the next laundry, at its own price', async () => {
    const item = { garment_name: 'Jeans', category_id: mens, service_type_id: await serviceId('Steam Iron'), unit: 'piece' }
    const mine = await add({ ...item, rate_paise: 2000 })
    const theirs = await add({ ...item, rate_paise: 2500 }, other)
    expect(theirs.body.data.garment_type_id).toBe(mine.body.data.garment_type_id)
    const price = async (s) => (await catalogue(s)).find((r) => r.garment_name === 'Jeans (Steam Iron)').rate_paise
    expect([await price(shop), await price(other)]).toEqual([2000, 2500])
  })

  it('a by-weight service stays out of the garments after an admin edits it', async () => {
    const wash = await one(`SELECT id, category_id, service_type_id, garment_name FROM garment_types WHERE name = 'Wash & Fold' AND is_active LIMIT 1`)
    const saved = await call('PUT', `/garment-types/${wash.id}`, admin, { name: 'Wash & Fold', categoryId: wash.category_id, serviceTypeId: wash.service_type_id })
    expect(saved.body.data.name).toBe('Wash & Fold')
    expect((await options()).garments.some((g) => /wash & fold/i.test(g.name))).toBe(false)
    await query('UPDATE garment_types SET garment_name = $2 WHERE id = $1', [wash.id, wash.garment_name])
  })

  it('refuses missing parts, bad prices, and shops without permission', async () => {
    const ok = { garment_name: 'Tie', category_id: mens, service_type_id: await serviceId('Dry Clean'), unit: 'piece', rate_paise: 100 }
    for (const patch of [{ garment_name: ' ' }, { category_id: undefined }, { category_id: 'x' }, { service_type_id: undefined }, { unit: undefined }, { unit: 'litre' }, { rate_paise: 0 }, { rate_paise: 1.5 }, { image_url: 'https://evil.example/x.png' }]) {
      expect((await add({ ...ok, ...patch })).status, JSON.stringify(patch)).toBe(400)
    }
    await query('UPDATE vendors SET can_add_garments = false WHERE id = $1', [other.id])
    expect((await add(ok, other)).status).toBe(403)
    expect((await options(other)).can_add).toBe(false)
  })

  it('a removed category comes back empty, and a switched-off one is explained', async () => {
    const vs = await one('SELECT id FROM vendor_services WHERE vendor_id = $1 AND category_id = $2', [shop.id, mens])
    const item = { garment_name: `Tie ${stamp}`, category_id: mens, service_type_id: await serviceId('Dry Clean'), unit: 'piece', rate_paise: 100 }
    await query('UPDATE vendor_services SET is_available = false WHERE id = $1', [vs.id])
    expect((await add(item)).status).toBe(409)
    await query('UPDATE vendor_services SET is_available = true, deleted_at = NOW() WHERE id = $1', [vs.id])
    expect((await add(item)).status).toBe(201)
    expect((await catalogue()).filter((r) => r.category_id === mens).map((r) => r.garment_name)).toEqual([`Tie ${stamp}`])
  })

  it('the admin adds a service and unit for everyone, renames, and switches off', async () => {
    const svc = (await call('POST', '/admin/catalogue-options/services', admin, { name: `Polish ${stamp}` })).body.data
    const unit = await call('POST', '/admin/catalogue-options/units', admin, { name: `Box ${stamp}` })
    expect(unit.status).toBe(201)
    expect((await call('POST', '/admin/catalogue-options/services', admin, { name: `polish ${stamp}` })).status).toBe(409)
    for (const s of [shop, other]) {
      const o = await options(s)
      expect(o.services.map((x) => x.name)).toContain(`Polish ${stamp}`)
      expect(o.units.map((x) => x.name)).toContain(`Box ${stamp}`)
    }
    expect((await call('PATCH', `/admin/catalogue-options/services/${svc.id}`, admin, { is_active: false })).status).toBe(200)
    expect((await options()).services.map((x) => x.name)).not.toContain(`Polish ${stamp}`)
    expect((await add({ ...fresh(), service_name: `Polish ${stamp}` })).status).toBe(409)

    const all = (await call('GET', '/admin/catalogue-options', admin)).body.data
    expect(all.vendor_categories.map((c) => c.name)).toContain(`Kids ${stamp}`)
    expect((await call('GET', '/admin/catalogue-options', shop.token)).status).toBe(403)

    // Renaming a service carries over to the items sold under it; a unit is only switched off.
    const starch = all.services.find((s) => s.name === `Starch ${stamp}` && s.vendor_name.startsWith('Item Shop 2'))
    expect((await call('PATCH', `/admin/catalogue-options/services/${starch.id}`, admin, { name: `Stiff ${stamp}` })).status).toBe(200)
    expect((await catalogue()).map((r) => r.garment_name)).toContain(`Frock ${stamp} (Stiff ${stamp})`)
    await call('PATCH', `/admin/catalogue-options/services/${starch.id}`, admin, { name: `Starch ${stamp}` })
    expect((await call('PATCH', `/admin/catalogue-options/units/${unit.body.data.id}`, admin, { name: 'Crate' })).status).toBe(400)
  })

  it('the admin picks a service on a shared item, and renames a shop\'s item', async () => {
    const made = (await call('POST', '/garment-types', admin, { name: `Cape ${stamp}`, categoryId: mens, unit: 'meter', serviceTypeId: await serviceId('Steam Iron') })).body.data
    expect(made.name).toBe(`Cape ${stamp} (Steam Iron)`)
    await call('PUT', `/garment-types/${made.id}`, admin, { name: `Cape ${stamp}`, categoryId: mens, serviceTypeId: await serviceId('Dry Clean') })
    const listed = (await call('GET', `/garment-types?limit=100&category=${mens}`, admin)).body.data.find((g) => g.id === made.id)
    expect(listed).toMatchObject({ name: `Cape ${stamp}`, garment_name: `Cape ${stamp}`, service_name: 'Dry Clean', unit: 'meter' })

    const frock = (await call('GET', '/vendors/admin/vendor-items', admin)).body.data.find((i) => i.name === `Frock ${stamp}`)
    expect(frock.service_name).toBe(`Starch ${stamp}`)
    const renamed = await call('PATCH', `/vendors/admin/vendor-items/${frock.id}`, admin, { name: `Gown ${stamp}` })
    expect(renamed.body.data.name).toBe(`Gown ${stamp} (Starch ${stamp})`)

    // The photo can be corrected, or taken away; only pictures from our own server are taken.
    const photo = 'https://res.cloudinary.com/demo/slipper.jpg'
    const item = `/vendors/admin/vendor-items/${frock.id}`
    expect((await call('PATCH', item, admin, { image_url: photo })).body.data).toMatchObject({ image_url: photo, name: `Gown ${stamp} (Starch ${stamp})` })
    expect((await call('PATCH', item, admin, { image_url: 'https://evil.test/x.jpg' })).status).toBe(400)
    expect((await call('PATCH', item, admin, { is_active: true })).body.data.image_url).toBe(photo)
    expect((await call('PATCH', item, admin, { image_url: null })).body.data.image_url).toBeNull()
  })

  it('leaves the live catalogue names alone', async () => {
    expect(await one(`SELECT COUNT(*)::int AS n FROM garment_types WHERE name = 'Wash & Fold' AND unit = 'kg' AND service_type_id IS NOT NULL`)).toEqual({ n: 1 })
    expect(await one(`SELECT COUNT(*)::int AS n FROM garment_types WHERE created_by_vendor_id IS NULL AND service_type_id IS NULL`)).toEqual({ n: 0 })
  })
})
