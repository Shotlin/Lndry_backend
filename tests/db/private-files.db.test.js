import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { DB_TESTS, applyTestEnv, makePool, buildTestApp, tokenFor, seedUser, uid } from './harness.js'

/** KYC and captain documents: accepted by content, encrypted on disk, served only to those allowed. */
describe.skipIf(!DB_TESTS)('private documents (real DB)', () => {
  let app, pool, root, docs, media, admin, adminToken, jpeg, png
  const PDF = Buffer.from('%PDF-1.4\n% price list\n')
  const ip = () => `198.51.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`
  const call = (token, method, url, extra = {}) => app.inject({
    method, url, remoteAddress: ip(), ...extra,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra.headers },
  })
  function upload(token, url, file, fields = {}, filename = 'x.jpg') {
    const boundary = `----t${uid()}`
    const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`))
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`), file, Buffer.from(`\r\n--${boundary}--\r\n`))
    return call(token, 'POST', url, { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } })
  }
  const files = () => fs.readdir(docs).catch(() => [])
  const onDisk = async (table, column, id) => {
    const { rows } = await pool.query(`SELECT ${column} AS url FROM ${table} WHERE id = $1`, [id])
    return path.join(docs, path.basename(rows[0].url))
  }

  async function seedApplicant() {
    const user = await seedUser(pool)
    const token = tokenFor(user)
    const res = await call(token, 'POST', '/api/v1/vendor-applications/applications', { payload: { name: 'Doc Laundry' } })
    return { user, token, appId: res.json().data.id }
  }

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lndry-docs-'))
    docs = path.join(root, 'documents'); media = path.join(root, 'media')
    applyTestEnv({ DATA_ENCRYPTION_KEY: 'db-test-data-key-0123456789-0123456789', DOCUMENTS_DIR: docs, MEDIA_DIR: media, STORAGE_DRIVER: 'local', MAX_FILE_SIZE: '100000' })
    pool = makePool()
    app = await buildTestApp()
    admin = await seedUser(pool, { role: 'ADMIN' })
    adminToken = tokenFor(admin, { platform_role: 'SUPER_ADMIN' })
    const sharp = (await import('sharp')).default
    const image = sharp({ create: { width: 200, height: 200, channels: 3, background: '#246' } })
    jpeg = await image.clone().jpeg().toBuffer()
    png = await image.clone().png().toBuffer()
  })
  afterAll(async () => {
    await app?.close(); await pool?.end()
    if (root) await fs.rm(root, { recursive: true, force: true })
  })

  it('partner application: upload, encrypted on disk, admin preview, replace and delete remove files', async () => {
    const { token, appId } = await seedApplicant()
    const url = `/api/v1/vendor/applications/${appId}/documents`
    const first = await upload(token, url, jpeg, { document_type: 'owner_identity' }, '../../evil.html')
    expect(first.statusCode).toBe(201)
    const id = first.json().data.document_id
    const file = await onDisk('vendor_documents', 'file_url', id)
    expect(path.basename(file)).toMatch(/^[0-9a-f-]{36}\.jpg$/)
    expect((await fs.readFile(file)).subarray(0, 9).toString()).toBe('LNDRYENC1')

    const preview = await call(adminToken, 'GET', `/api/v1/vendors/admin/documents/${id}/preview`)
    expect(preview.statusCode).toBe(200)
    expect(preview.headers['content-type']).toBe('image/jpeg')
    expect(preview.headers['cache-control']).toContain('no-store')
    expect([...preview.rawPayload.subarray(0, 2)]).toEqual([0xff, 0xd8])
    expect((await call(adminToken, 'GET', `/api/v1/secure-documents/${id}`)).statusCode).toBe(200)

    const second = await upload(token, url, png, { document_type: 'owner_identity' })
    expect(second.statusCode).toBe(201)
    await expect(fs.stat(file)).rejects.toThrow()

    const file2 = await onDisk('vendor_documents', 'file_url', second.json().data.document_id)
    const removed = await call(token, 'DELETE', `${url}/${second.json().data.document_id}`)
    expect(removed.statusCode).toBe(200)
    await expect(fs.stat(file2)).rejects.toThrow()
  })

  it('refuses other content, oversized files, unknown types and other people, writing nothing', async () => {
    const { token, appId } = await seedApplicant()
    const url = `/api/v1/vendor/applications/${appId}/documents`
    const before = (await files()).length
    const cases = [
      [await upload(token, url, Buffer.from('<html><script>1</script>'), { document_type: 'shop_photo' }), 400],
      [await upload(token, url, Buffer.concat([jpeg.subarray(0, 3), Buffer.alloc(50)]), { document_type: 'shop_photo' }), 400],
      [await upload(token, url, Buffer.concat([PDF, Buffer.alloc(200000)]), { document_type: 'service_list' }), 413],
      [await upload(token, url, jpeg, { document_type: 'anything' }), 400],
      [await upload(tokenFor(await seedUser(pool)), url, jpeg, { document_type: 'shop_photo' }), 403],
    ]
    for (const [res, status] of cases) expect(res.statusCode, res.body).toBe(status)
    expect((await files()).length).toBe(before)
    expect((await upload(token, url, PDF, { document_type: 'service_list' }, 'list.pdf')).statusCode).toBe(201)
  })

  it('old unencrypted files still open; admin upload and delete; /uploads/document', async () => {
    const { user, token, appId } = await seedApplicant()
    await fs.mkdir(docs, { recursive: true })
    await fs.writeFile(path.join(docs, 'legacy-file.pdf'), PDF)
    const { rows: [old] } = await pool.query(
      `INSERT INTO vendor_documents (vendor_application_id, document_type, file_url) VALUES ($1, 'service_list', 'private://documents/legacy-file.pdf') RETURNING id`, [appId])
    const res = await call(adminToken, 'GET', `/api/v1/vendors/admin/documents/${old.id}/preview`)
    expect(res.headers['content-type']).toBe('application/pdf')
    expect(res.rawPayload.equals(PDF)).toBe(true)

    const made = await call(adminToken, 'POST', '/api/v1/vendors/admin/create', {
      payload: { phone: `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`, name: 'Docs Vendor', owner_name: 'O', address_line1: 'a', city: 'Kolkata', state: 'WB', pincode: '700001', lat: 22.5, lng: 88.3 },
    })
    const vendorId = made.json().data.id
    const up = await upload(adminToken, `/api/v1/vendors/admin/${vendorId}/documents`, jpeg, { document_type: 'pan_card' })
    expect(up.statusCode).toBe(201)
    const file = await onDisk('vendor_documents', 'file_url', up.json().data.id)
    expect((await call(adminToken, 'DELETE', `/api/v1/vendors/admin/${vendorId}/documents/${up.json().data.id}`)).statusCode).toBe(200)
    await expect(fs.stat(file)).rejects.toThrow()

    await pool.query('UPDATE vendors SET created_by = $1 WHERE id = $2', [user.id, vendorId])
    const own = await upload(token, '/api/v1/uploads/document', jpeg, { document_type: 'gst_certificate' })
    expect(own.statusCode, own.body).toBe(201)
    const ownFile = await onDisk('vendor_documents', 'file_url', own.json().data.document_id)
    expect((await call(token, 'DELETE', `/api/v1/uploads/${own.json().data.document_id}`, { payload: { reason: 'replaced' } })).statusCode).toBe(200)
    await expect(fs.stat(ownFile)).rejects.toThrow()
  })

  it('captain documents are private: the captain and admins only; existing links keep working', async () => {
    const rider = await seedUser(pool, { role: 'RIDER' })
    const other = await seedUser(pool, { role: 'RIDER' })
    const up = await upload(tokenFor(rider), '/api/v1/delivery/documents/license', jpeg)
    expect(up.statusCode, up.body).toBe(200)
    const { id, url, doc_url } = up.json().data
    expect(url).toBe(`https://api.lndry.in/api/v1/delivery/documents/${id}/file`)
    expect(doc_url).toBe(url)
    const file = await onDisk('rider_documents', 'doc_url', id)
    expect((await fs.readFile(file)).subarray(0, 9).toString()).toBe('LNDRYENC1')
    await expect(fs.readdir(media)).rejects.toThrow()

    const mine = await call(tokenFor(rider), 'GET', new URL(url).pathname)
    expect(mine.statusCode).toBe(200)
    expect(mine.headers['content-type']).toBe('image/jpeg')
    expect(mine.headers['cross-origin-resource-policy']).toBe('same-site')
    expect((await call(tokenFor(other), 'GET', new URL(url).pathname)).statusCode).toBe(404)
    expect((await call(tokenFor(await seedUser(pool)), 'GET', new URL(url).pathname)).statusCode).toBe(403)
    expect((await call(null, 'GET', new URL(url).pathname)).statusCode).toBe(401)

    const listed = await call(adminToken, 'GET', `/api/v1/admin/riders/${rider.id}/documents`)
    const adminUrl = listed.json().data[0].doc_url
    expect(adminUrl).toBe(`https://api.lndry.in/api/v1/admin/riders/${rider.id}/documents/${id}/file`)
    const viaCookie = await call(null, 'GET', new URL(adminUrl).pathname, { headers: { cookie: `accessToken=${adminToken}` } })
    expect(viaCookie.statusCode).toBe(200)
    expect([...viaCookie.rawPayload.subarray(0, 2)]).toEqual([0xff, 0xd8])
    expect((await call(tokenFor(rider), 'GET', new URL(adminUrl).pathname)).statusCode).toBe(403)
    expect((await call(adminToken, 'GET', `/api/v1/admin/riders/${other.id}/documents/${id}/file`)).statusCode).toBe(404)

    expect((await upload(tokenFor(rider), '/api/v1/delivery/documents/license', png)).statusCode).toBe(200)
    await expect(fs.stat(file)).rejects.toThrow()
    expect((await upload(tokenFor(rider), '/api/v1/delivery/documents/selfie', jpeg)).statusCode).toBe(400)

    await pool.query(`INSERT INTO rider_documents (rider_id, doc_type, doc_url) VALUES ($1, 'aadhaar', 'https://res.cloudinary.com/x/a.jpg')`, [other.id])
    const oldList = await call(tokenFor(other), 'GET', '/api/v1/delivery/documents')
    expect(oldList.json().data.documents[0].url).toBe('https://res.cloudinary.com/x/a.jpg')
  })
})
