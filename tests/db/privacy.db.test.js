import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { DB_TESTS, applyTestEnv, makePool, seedUser, seedAddress, tokenFor, buildTestApp, uid } from './harness.js'

/** Privacy Centre: notice, consent, data download, requests, nominee, breach register, retention. */
describe.skipIf(!DB_TESTS)('privacy centre (real database)', () => {
  let app, pool

  beforeAll(async () => {
    applyTestEnv()
    pool = makePool()
    app = await buildTestApp()
  }, 60000)
  afterAll(async () => { await app?.close(); await pool?.end() }, 30000)

  const call = (method, url, { user, body } = {}) => app.inject({
    method, url: `/api/v1${url}`, payload: body,
    remoteAddress: `10.9.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`,
    headers: user ? { authorization: `Bearer ${tokenFor(user)}` } : {},
  })
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0]
  const admin = () => seedUser(pool, { role: 'ADMIN', name: 'Privacy Admin' })
  const consent = (user, choices, extra = {}) => call('POST', '/privacy/consents', {
    user, body: { notice_version: '2026-12-30', lang: 'en', audience: 'CUSTOMER', adult_confirmed: true, choices, ...extra },
  })

  it('gives the notice to anyone, in each language and audience', async () => {
    for (const audience of ['CUSTOMER', 'PARTNER', 'CAPTAIN']) {
      for (const lang of ['en', 'hi', 'hi_Latn']) {
        const res = await call('GET', `/privacy/notice?audience=${audience}&lang=${lang}`)
        expect(res.statusCode).toBe(200)
        const d = res.json().data
        expect(d).toMatchObject({ audience, lang, complaint_days: 30, contact: { email: 'privacy@lndry.in' } })
        expect(d.items.length).toBeGreaterThan(3)
        expect(d.purposes.map((p) => [p.key, p.required])).toEqual([['SERVICE', true], ['MARKETING', false], ['LOCATION', false]])
        expect(Object.keys(d.links)).toEqual(['privacy', 'terms', 'deletion'])
      }
    }
  })

  it('keeps every consent choice as history', async () => {
    const user = await seedUser(pool)
    expect((await call('GET', '/privacy/consents', { user })).json().data.needs_notice).toBe(true)
    const first = await consent(user, [{ purpose: 'SERVICE', granted: true }, { purpose: 'MARKETING', granted: true }])
    expect(first.json().data.needs_notice).toBe(false)
    const second = await consent(user, [{ purpose: 'MARKETING', granted: false }])
    expect(second.json().data.consents.find((c) => c.purpose === 'MARKETING').granted).toBe(false)
    expect(second.json().data.needs_notice).toBe(false)
    expect((await one('SELECT COUNT(*)::int AS n FROM user_consents WHERE user_id = $1', [user.id])).n).toBe(3)
    const bad = await consent(user, [{ purpose: 'SPAM', granted: true }])
    expect(bad.statusCode).toBe(400)
  })

  it('leaves a person who withdrew marketing out of campaigns', async () => {
    const { countAudience } = await import('../../src/modules/admin/notifications/audience.js')
    const user = await seedUser(pool)
    await pool.query(`INSERT INTO devices (user_id, device_id, platform, fcm_token) VALUES ($1, 'm1', 'android', $2)`,
      [user.id, `tok-${uid()}`])
    await pool.query(`INSERT INTO fcm_tokens (user_id, token, platform, app_type, is_active, device_id) VALUES ($1, $2, 'android', 'customer', true, 'm1')`,
      [user.id, `tok-${uid()}`])
    const spec = { kind: 'USER', userId: user.id }
    expect((await countAudience(spec)).users).toBe(1)
    await consent(user, [{ purpose: 'MARKETING', granted: false }])
    expect((await countAudience(spec)).users).toBe(0)
    await consent(user, [{ purpose: 'MARKETING', granted: true }])
    expect((await countAudience(spec)).users).toBe(1)
  })

  it('exports only the own data, masks bank and PAN, three times a day', async () => {
    const user = await seedUser(pool, { name: 'Export Me' })
    const other = await seedUser(pool, { name: 'Not Exported' })
    await seedAddress(pool, user.id, { lat: 22.5, lng: 88.3 })
    await pool.query(`INSERT INTO addresses (user_id, address_line1, city, pincode) VALUES ($1, 'Secret Other Street', 'Pune', '411001')`, [other.id])
    await pool.query(
      `INSERT INTO vendor_applications (owner_id, name, status, bank_account_number, pan_number) VALUES ($1, 'My Shop', 'DRAFT', '112233445566', 'PQRSX9876Z')`,
      [user.id])
    const res = await call('GET', '/privacy/export', { user })
    expect(res.statusCode).toBe(200)
    const d = res.json().data
    for (const key of ['generated_at', 'profile', 'addresses', 'orders', 'payments', 'wallet', 'reviews', 'tickets', 'consents', 'partner']) {
      expect(d).toHaveProperty(key)
    }
    expect(d.profile.name).toBe('Export Me')
    expect(d.addresses).toHaveLength(1)
    const text = res.body
    for (const secret of ['Secret Other Street', other.phone, '112233445566', 'PQRSX9876Z', 'password_hash']) {
      expect(text).not.toContain(secret)
    }
    expect(d.partner.applications[0].bank_account_number).toBe('••••5566')
    expect((await call('GET', '/privacy/export', { user })).statusCode).toBe(200)
    expect((await call('GET', '/privacy/export', { user })).statusCode).toBe(200)
    expect((await call('GET', '/privacy/export', { user })).statusCode).toBe(429)
  })

  it('takes a complaint, gives a number and due date, and an admin answers it', async () => {
    const user = await seedUser(pool)
    const res = await call('POST', '/privacy/requests', { user, body: { type: 'GRIEVANCE', message: 'Please check my data' } })
    expect(res.statusCode).toBe(201)
    const made = res.json().data
    expect(made).toMatchObject({ type: 'GRIEVANCE', status: 'OPEN', response: null })
    expect(made.reference).toMatch(/^PR-\d{8}-[0-9A-F]{10}$/)
    expect(Math.round((new Date(made.due_at) - new Date(made.created_at)) / 86400000)).toBe(30)
    const boss = await admin()
    const listed = await call('GET', '/admin/privacy/requests?status=OPEN&limit=100', { user: boss })
    expect(listed.json().data.some((r) => r.id === made.id)).toBe(true)
    const answer = { response: 'Done, please check.', status: 'RESOLVED' }
    expect((await call('POST', `/admin/privacy/requests/${made.id}/respond`, { user: boss, body: answer })).statusCode).toBe(200)
    expect((await call('POST', `/admin/privacy/requests/${made.id}/respond`, { user: boss, body: answer })).statusCode).toBe(409)
    const mine = await call('GET', '/privacy/requests', { user })
    expect(mine.json().data[0]).toMatchObject({ status: 'RESOLVED', response: 'Done, please check.' })
    const theirs = await call('GET', '/privacy/requests', { user: await seedUser(pool) })
    expect(theirs.json().data).toEqual([])
  })

  it('stores, changes and removes a nominee', async () => {
    const user = await seedUser(pool)
    expect((await call('GET', '/privacy/nominee', { user })).json().data).toBeNull()
    const body = { name: 'Asha Rao', phone: '+91 98765 43210', relation: 'sister' }
    expect((await call('PUT', '/privacy/nominee', { user, body })).json().data).toEqual(body)
    await call('PUT', '/privacy/nominee', { user, body: { ...body, relation: 'friend' } })
    expect((await call('GET', '/privacy/nominee', { user })).json().data.relation).toBe('friend')
    await call('DELETE', '/privacy/nominee', { user })
    expect((await call('GET', '/privacy/nominee', { user })).json().data).toBeNull()
  })

  it('needs a login everywhere except the notice and the website form', async () => {
    for (const [method, url] of [['GET', '/privacy/consents'], ['GET', '/privacy/export'], ['GET', '/privacy/requests'],
      ['GET', '/privacy/nominee'], ['GET', '/privacy/deletion']]) {
      expect((await call(method, url)).statusCode).toBe(401)
    }
  })

  it('keeps the breach register with a 72-hour report time and notifies users', async () => {
    const boss = await admin()
    const customer = await seedUser(pool)
    const detected = '2026-12-01T10:00:00.000Z'
    const made = await call('POST', '/admin/privacy/breaches', {
      user: boss, body: { title: 'Test incident', description: 'A test entry', detected_at: detected, affected_scope: 'test' },
    })
    expect(made.statusCode).toBe(201)
    const breach = made.json().data
    expect(new Date(breach.report_due_at) - new Date(breach.detected_at)).toBe(72 * 3600 * 1000)
    const patched = await call('PATCH', `/admin/privacy/breaches/${breach.id}`, {
      user: boss, body: { status: 'REPORTED', board_informed_at: '2026-12-01T12:00:00.000Z', notes: 'told' },
    })
    expect(patched.json().data).toMatchObject({ status: 'REPORTED', notes: 'told' })
    await consent(customer, [{ purpose: 'MARKETING', granted: false }])
    const sent = await call('POST', `/admin/privacy/breaches/${breach.id}/notify-users`, {
      user: boss, body: { message: 'Please read this safety notice.', audience: 'CUSTOMER' },
    })
    expect(sent.statusCode).toBe(200)
    expect(sent.json().data.notified).toBeGreaterThan(0)
    expect(await one(`SELECT 1 AS ok FROM notifications WHERE user_id = $1 AND body = 'Please read this safety notice.'`, [customer.id]))
      .toBeTruthy()
    expect((await call('GET', '/admin/privacy/breaches', { user: boss })).json().data.length).toBeGreaterThan(0)
    const summary = await call('GET', '/admin/privacy/consents/summary', { user: boss })
    expect(summary.json().data.purposes.map((p) => p.purpose)).toEqual(['SERVICE', 'MARKETING', 'LOCATION'])
  })

  it('keeps customers out of every admin privacy route', async () => {
    const user = await seedUser(pool)
    const id = uid()
    for (const [method, url, body] of [
      ['GET', '/admin/privacy/requests'], ['POST', `/admin/privacy/requests/${id}/respond`, { response: 'no', status: 'RESOLVED' }],
      ['GET', '/admin/privacy/breaches'], ['POST', '/admin/privacy/breaches', { title: 'abc', description: 'abc', detected_at: '2026-12-01T10:00:00Z' }],
      ['PATCH', `/admin/privacy/breaches/${id}`, {}], ['POST', `/admin/privacy/breaches/${id}/notify-users`, { message: 'a longer message', audience: 'ALL' }],
      ['GET', '/admin/privacy/consents/summary'], ['POST', `/admin/account-deletion-requests/${id}/cancel`],
    ]) {
      expect((await call(method, url, { user, body })).statusCode, url).toBe(403)
    }
  })

  it('purges only what has passed its keeping time', async () => {
    const { runDataRetention } = await import('../../src/workers/data-retention.worker.js')
    const ref = uid()
    await pool.query(
      `INSERT INTO retained_records (user_ref, record_type, payload_enc, retain_until)
       VALUES ($1, 'ORDER', 'v1:a:b:c', NOW() - INTERVAL '1 day'), ($1, 'ORDER', 'v1:a:b:c', NOW() + INTERVAL '1 day')`, [ref])
    const user = await seedUser(pool)
    await consent(user, [{ purpose: 'SERVICE', granted: true }])
    await runDataRetention()
    expect((await one('SELECT COUNT(*)::int AS n FROM retained_records WHERE user_ref = $1', [ref])).n).toBe(1)
    expect((await one('SELECT COUNT(*)::int AS n FROM user_consents WHERE user_id = $1', [user.id])).n).toBe(1)
  })
})
