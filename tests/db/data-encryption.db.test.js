import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { DB_TESTS, applyTestEnv, makePool, buildTestApp, tokenFor, seedUser } from './harness.js'

/** Bank and PAN details are unreadable in the tables and unchanged in the API. */
describe.skipIf(!DB_TESTS)('personal data encryption (real DB)', () => {
  let app, pool, crypto_, dir
  const BANK = { bank_account_number: '123456789012', bank_ifsc: 'HDFC0001234', bank_name: 'HDFC', bank_holder_name: 'Asha Rao' }
  const PAN = 'ABCDE1234F'
  const FIELDS = ['bank_account_number', 'bank_ifsc', 'bank_holder_name', 'pan_number']
  const ip = () => `198.51.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`
  const call = (token, method, url, payload) => app.inject({
    method, url, payload, remoteAddress: ip(), headers: { authorization: `Bearer ${token}` },
  })
  let admin, adminToken

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lndry-enc-'))
    applyTestEnv({ DATA_ENCRYPTION_KEY: 'db-test-data-key-0123456789-0123456789', DOCUMENTS_DIR: dir, MEDIA_DIR: dir, STORAGE_DRIVER: 'local' })
    pool = makePool()
    app = await buildTestApp()
    crypto_ = await import('../../src/utils/field-crypto.js')
    admin = await seedUser(pool, { role: 'ADMIN' })
    adminToken = tokenFor(admin, { platform_role: 'SUPER_ADMIN' })
  })
  afterAll(async () => {
    await app?.close(); await pool?.end()
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  })

  const expectSealed = (row, fields = FIELDS) => {
    for (const f of fields) expect(row[f], f).toMatch(/^enc1:/)
    expect(JSON.stringify(row)).not.toContain(BANK.bank_account_number)
    expect(JSON.stringify(row)).not.toContain(PAN)
  }
  const expectPlain = (body) => {
    expect(body.bank_account_number).toBe(BANK.bank_account_number)
    expect(body.bank_ifsc).toBe(BANK.bank_ifsc)
    expect(body.bank_holder_name).toBe(BANK.bank_holder_name)
    expect(body.pan_number).toBe(PAN)
  }

  it('encrypts an onboarding application, keeps it through approval, and shows it to owner, admin and payout', async () => {
    const owner = await seedUser(pool)
    const token = tokenFor(owner)
    const created = await call(token, 'POST', '/api/v1/vendor-applications/applications', { name: 'Sealed Laundry' })
    expect(created.statusCode).toBe(201)
    const appId = created.json().data.id
    expect((await call(token, 'PATCH', `/api/v1/vendor/applications/${appId}/owner`, BANK)).statusCode).toBe(200)
    const business = await call(token, 'PATCH', `/api/v1/vendor/applications/${appId}/business`, { pan_number: PAN })
    expectPlain(business.json().data)

    const raw = async (table, where, id) => (await pool.query(`SELECT * FROM ${table} WHERE ${where} = $1`, [id])).rows[0]
    expectSealed(await raw('vendor_applications', 'id', appId))

    const mine = await call(token, 'GET', '/api/v1/vendor/applications/me')
    expectPlain(mine.json().data.application)
    expect(mine.json().data.missing_steps).not.toContain('bank_details')

    await pool.query(`UPDATE vendor_applications SET address_line1 = '1 Road', city = 'Kolkata', state = 'West Bengal',
                      pincode = '700001', lat = 22.57, lng = 88.36 WHERE id = $1`, [appId])
    const reviewed = await call(adminToken, 'POST', `/api/v1/vendors/admin/${appId}/review`, { status: 'APPROVED' })
    expect(reviewed.statusCode).toBe(200)
    const vendorRow = await raw('vendors', 'created_by', owner.id)
    expectSealed(vendorRow)

    expectPlain((await call(adminToken, 'GET', `/api/v1/vendors/admin/${vendorRow.id}`)).json().data)
    expectPlain((await call(adminToken, 'GET', `/api/v1/shops/${vendorRow.id}`)).json().data)
    expectPlain((await call(adminToken, 'GET', `/api/v1/shops/${vendorRow.id}`)).json().data) // cached read
    expectPlain((await call(token, 'GET', '/api/v1/vendor/profile')).json().data)

    const list = await call(adminToken, 'GET', '/api/v1/vendors/admin/list?limit=100')
    expect(list.body).not.toContain(BANK.bank_account_number)
    expect(list.body).not.toContain('bank_account_number')

    const { ShopFinancialsWriteRepository } = await import('../../src/modules/shop-financials/shop-financials.write.repository.js')
    const client = await pool.connect()
    try {
      const bank = await new ShopFinancialsWriteRepository().findShopBankDetails(client, vendorRow.id)
      expect(bank).toEqual(BANK)
    } finally { client.release() }

    // Saving from the admin screen stores it encrypted again.
    const saved = await call(adminToken, 'PATCH', `/api/v1/shops/${vendorRow.id}`, { bank_account_number: '999988887777' })
    expect(saved.statusCode).toBe(200)
    expect(saved.json().data.bank_account_number).toBe('999988887777')
    expect((await raw('vendors', 'id', vendorRow.id)).bank_account_number).toMatch(/^enc1:/)
    // Audit rows are written in the background.
    let audit = []
    await expect.poll(async () => {
      audit = (await pool.query(`SELECT * FROM audit_logs WHERE target_id::text = $1 AND action = 'shop_updated'`, [vendorRow.id])).rows
      return audit.length
    }).toBeGreaterThan(0)
    for (const value of [PAN, BANK.bank_ifsc, BANK.bank_holder_name, BANK.bank_account_number, '999988887777']) {
      expect(JSON.stringify(audit)).not.toContain(value)
    }
  })

  it('encrypts a vendor created by an admin', async () => {
    const phone = `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`
    const res = await call(adminToken, 'POST', '/api/v1/vendors/admin/create', {
      phone, name: 'Admin Made', owner_name: 'Ravi', address_line1: '2 Road', city: 'Kolkata', state: 'West Bengal',
      pincode: '700001', lat: 22.57, lng: 88.36, pan_number: PAN, ...BANK,
    })
    expect(res.statusCode).toBe(201)
    expectPlain(res.json().data)
    expectSealed((await pool.query('SELECT * FROM vendors WHERE id = $1', [res.json().data.id])).rows[0])
    expectSealed((await pool.query('SELECT * FROM vendor_applications WHERE phone = $1', [phone])).rows[0])
  })

  it('shows captain bank details to the captain and the admin only', async () => {
    const rider = await seedUser(pool, { role: 'RIDER' })
    await pool.query(`INSERT INTO rider_profiles (user_id, bank_account_number, bank_ifsc) VALUES ($1, $2, $3)`,
      [rider.id, crypto_.encryptField(BANK.bank_account_number), crypto_.encryptField(BANK.bank_ifsc)])
    for (const res of [
      await call(tokenFor(rider), 'GET', '/api/v1/delivery/profile'),
      await call(adminToken, 'GET', `/api/v1/admin/riders/${rider.id}`),
    ]) {
      expect(res.statusCode).toBe(200)
      expect(res.body).toContain(BANK.bank_account_number)
      expect(res.body).not.toContain('enc1:')
    }
    const { AdminRepository } = await import('../../src/modules/admin/admin.repository.js')
    const listed = await new AdminRepository().getAllRiders({ offset: 0, limit: 500 })
    expect(JSON.stringify(listed.riders)).not.toContain('enc1:')
  })

  it('reads old plain values unchanged and never returns ciphertext it cannot read', () => {
    const sealed = crypto_.encryptField(PAN)
    expect(crypto_.decryptField(PAN)).toBe(PAN)
    expect(crypto_.encryptField(sealed)).toBe(sealed)
    expect(crypto_.encryptField(null)).toBeNull()
    expect(crypto_.encryptField('  ')).toBe('  ')
    expect(crypto_.decryptField(crypto_.encryptField('enc1:typed by a user'))).toBe('enc1:typed by a user')
    const broken = sealed.slice(0, -4) + (sealed.endsWith('AAAA') ? 'BBBB' : 'AAAA')
    expect(crypto_.decryptField(broken)).toBeNull()
  })

  it('script: dry run changes nothing, apply encrypts old rows once, decrypt restores them', async () => {
    const { run } = await import('../../scripts/encrypt-existing-data.js')
    const owner = await seedUser(pool)
    const media = path.join(dir, 'riders', owner.id, 'documents')
    const client = await pool.connect() // everything here is rolled back
    try {
      await client.query('BEGIN')
      const { rows: [row] } = await client.query(
        `INSERT INTO vendor_applications (owner_id, name, status, bank_account_number, bank_ifsc, bank_holder_name, pan_number)
         VALUES ($1, 'Old Row', 'DRAFT', $2, $3, $4, $5) RETURNING id`,
        [owner.id, BANK.bank_account_number, BANK.bank_ifsc, BANK.bank_holder_name, PAN])
      const read = async () => (await client.query('SELECT * FROM vendor_applications WHERE id = $1', [row.id])).rows[0]

      // An unencrypted KYC file and a captain image in media storage.
      await fs.writeFile(path.join(dir, 'old-kyc.pdf'), '%PDF-1.4 old')
      await client.query(`INSERT INTO vendor_documents (vendor_application_id, document_type, file_url)
                          VALUES ($1, 'pan_card', 'private://documents/old-kyc.pdf')`, [row.id])
      const id = (await import('node:crypto')).randomUUID()
      const sharp = (await import('sharp')).default
      await fs.mkdir(path.join(media, 'thumb'), { recursive: true })
      const webp = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#333' } }).webp().toBuffer()
      await fs.writeFile(path.join(media, `${id}.webp`), webp)
      const publicUrl = `https://api.lndry.in/media/riders/${owner.id}/documents/${id}.webp`
      const { rows: [doc] } = await client.query(
        `INSERT INTO rider_documents (rider_id, doc_type, doc_url) VALUES ($1, 'license', $2) RETURNING id`, [owner.id, publicUrl])
      const docUrl = async () => (await client.query('SELECT doc_url FROM rider_documents WHERE id = $1', [doc.id])).rows[0].doc_url

      const dry = await run(client, 'dry-run')
      expect(dry['vendor_applications.pan_number']).toBeGreaterThanOrEqual(1)
      expect((await read()).pan_number).toBe(PAN)
      expect(await docUrl()).toBe(publicUrl)

      const applied = await run(client, 'apply')
      expectSealed(await read())
      expect((await fs.readFile(path.join(dir, 'old-kyc.pdf'))).toString('latin1')).toMatch(/^LNDRYENC1/)
      expect(await docUrl()).toBe(`private://documents/captain-moved-${id}.webp`)
      await expect(fs.stat(path.join(media, `${id}.webp`))).rejects.toThrow()
      expect(JSON.stringify(applied)).not.toContain(PAN)

      const again = await run(client, 'apply')
      expect(again['vendor_applications.pan_number']).toBe(0)
      expect(again['documents.files']).toBe(0)

      await run(client, 'decrypt')
      expectPlain(await read())
      expect(await fs.readFile(path.join(dir, 'old-kyc.pdf'), 'utf8')).toBe('%PDF-1.4 old')
      expect(await docUrl()).toBe(publicUrl)
      await fs.stat(path.join(media, `${id}.webp`))
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })
})
