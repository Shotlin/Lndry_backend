import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import bcrypt from 'bcrypt'
import jwt from 'jsonwebtoken'
import { authenticator } from 'otplib'
import { DB_TESTS, TEST_ENV, applyTestEnv, makePool, buildTestApp, tokenFor, seedUser, uid } from './harness.js'

/** Dashboard two-factor switched on: the whole flow, and what a half-finished sign-in can reach. */
describe.skipIf(!DB_TESTS)('admin two-factor (real DB)', () => {
  let app, pool
  const password = 'Correct-Horse-9!'
  const created = []
  const ip = () => `198.51.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`
  const call = (token, method, url, payload, headers = {}) => app.inject({
    method, url, payload, remoteAddress: ip(), headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  })
  const auth = (path) => `/api/v1/admin/auth${path}`
  const row = async (id) => (await pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0]
  /** A later test step may reuse the current time window. */
  const newWindow = (id) => pool.query('UPDATE users SET totp_last_step = NULL WHERE id = $1', [id])

  async function seedAdmin(extra = {}) {
    const email = `qa-${uid()}@example.com`
    const { rows: [u] } = await pool.query(
      `INSERT INTO users (phone, name, role, email, password_hash, platform_role, totp_enabled, totp_secret, totp_recovery_codes)
       VALUES ($1, 'QA Admin', 'ADMIN', $2, $3, 'SUPER_ADMIN', $4, $5, $6) RETURNING id`,
      [`9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`, email, await bcrypt.hash(password, 4),
       Boolean(extra.secret), extra.secret || null, extra.recovery || null])
    created.push(u.id)
    return { id: u.id, email }
  }
  const login = async (email) => (await call(null, 'POST', auth('/login'), { email, password })).json().data

  async function enrolled() {
    const user = await seedAdmin()
    const session = (await login(user.email)).accessToken
    const setup = (await call(session, 'POST', auth('/2fa/setup'))).json().data
    const code = () => authenticator.generate(setup.secret)
    const enabled = await call(session, 'POST', auth('/2fa/verify-and-enable'), { code: code() })
    expect(enabled.statusCode, enabled.body).toBe(200)
    await newWindow(user.id)
    return { ...user, session, setup, code }
  }

  beforeAll(async () => {
    applyTestEnv({ ADMIN_2FA_ENABLED: 'true', DATA_ENCRYPTION_KEY: 'db-test-data-key-0123456789-0123456789' })
    pool = makePool()
    app = await buildTestApp()
  })
  afterAll(async () => {
    await pool.query('DELETE FROM admin_activity_log WHERE admin_id = ANY($1)', [created]).catch(() => {})
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [created]).catch(() => {})
    await app?.close(); await pool?.end()
  })

  it('an admin without 2FA still signs in and is asked to set it up', async () => {
    const user = await seedAdmin()
    const data = await login(user.email)
    expect(data.requires2FA).toBeUndefined()
    const me = (await call(data.accessToken, 'GET', auth('/me'))).json().data
    expect(me).toMatchObject({ totp_enabled: false, totp_required: true })
  })

  it('stores the secret encrypted and recovery codes hashed; setup cannot replace a live secret', async () => {
    const admin = await enrolled()
    const stored = await row(admin.id)
    expect(stored.totp_secret).toMatch(/^enc1:/)
    expect(stored.totp_secret).not.toContain(admin.setup.secret)
    expect(stored.totp_recovery_codes).toHaveLength(8)
    for (const hash of stored.totp_recovery_codes) expect(hash).toMatch(/^\$2/)
    expect((await call(admin.session, 'POST', auth('/2fa/setup'))).statusCode).toBe(409)
    expect((await call(admin.session, 'GET', auth('/me'))).json().data.totp_enabled).toBe(true)
  })

  it('login -> pending token -> verify-2fa -> session; the pending token reaches nothing else', async () => {
    const admin = await enrolled()
    const data = await login(admin.email)
    expect(data.requires2FA).toBe(true)
    const pending = data.accessToken
    expect(jwt.decode(pending).role).toBe('MFA_PENDING')
    // Sockets and every other verifier use the ordinary key.
    expect(() => jwt.verify(pending, TEST_ENV.JWT_ACCESS_SECRET)).toThrow()

    for (const [method, url, payload] of [
      ['GET', auth('/me')], ['POST', auth('/change-password'), { currentPassword: password, newPassword: 'Another-Horse-99!' }],
      ['POST', auth('/select-shop'), { vendor_id: '00000000-0000-4000-8000-000000000000' }],
      ['POST', auth('/2fa/setup')], ['POST', auth('/2fa/disable'), { code: admin.code() }],
      ['POST', auth('/2fa/recovery-codes'), { code: admin.code() }], ['POST', auth('/step-up'), { totp_code: admin.code() }],
      ['GET', '/api/v1/admin/riders'], ['GET', '/api/v1/addresses'], ['GET', '/api/v1/delivery/profile'],
    ]) {
      const res = await call(pending, method, url, payload)
      expect(res.statusCode, `${method} ${url}`).toBe(401)
    }

    // Giving up is allowed.
    const giveUp = (await login(admin.email)).accessToken
    expect((await call(giveUp, 'POST', auth('/logout'))).statusCode).toBe(200)

    const done = await call(null, 'POST', auth('/verify-2fa'), { code: admin.code() }, { cookie: `accessToken=${pending}` })
    expect(done.statusCode, done.body).toBe(200)
    const session = done.json().data.accessToken
    expect((await call(session, 'GET', auth('/me'))).statusCode).toBe(200)
    // An ordinary session cannot be used as a pending one.
    expect((await call(session, 'POST', auth('/verify-2fa'), { code: admin.code() })).statusCode).toBe(403)
  })

  it('refuses the same code twice, then accepts the next one', async () => {
    const admin = await enrolled()
    const pending = (await login(admin.email)).accessToken
    const code = admin.code()
    expect((await call(pending, 'POST', auth('/verify-2fa'), { code })).statusCode).toBe(200)
    expect((await call(pending, 'POST', auth('/verify-2fa'), { code })).statusCode).toBe(401)
    const next = authenticator.clone({ epoch: Date.now() + 30_000 }).generate(admin.setup.secret)
    expect((await call(pending, 'POST', auth('/verify-2fa'), { code: next })).statusCode).toBe(200)
  })

  it('locks the account after five wrong codes, even with a new password login', async () => {
    const admin = await enrolled()
    const wrong = admin.code() === '000000' ? '111111' : '000000'
    const pending = (await login(admin.email)).accessToken
    for (let i = 0; i < 5; i++) expect((await call(pending, 'POST', auth('/verify-2fa'), { code: wrong })).statusCode).toBe(401)
    const fresh = (await login(admin.email)).accessToken
    const locked = await call(fresh, 'POST', auth('/verify-2fa'), { code: admin.code() })
    expect(locked.statusCode).toBe(429)
    await pool.query(`UPDATE users SET totp_locked_until = NOW() - INTERVAL '1 second' WHERE id = $1`, [admin.id])
    expect((await call(fresh, 'POST', auth('/verify-2fa'), { code: admin.code() })).statusCode).toBe(200)
  })

  it('a full attempt counter without a lock still ends in a lock that expires', async () => {
    const admin = await enrolled()
    const pending = (await login(admin.email)).accessToken
    await pool.query('UPDATE users SET totp_failed_count = 5, totp_locked_until = NULL WHERE id = $1', [admin.id])
    expect((await call(pending, 'POST', auth('/verify-2fa'), { code: admin.code() })).statusCode).toBe(429)
    expect((await row(admin.id)).totp_locked_until).not.toBeNull()
    await pool.query(`UPDATE users SET totp_locked_until = NOW() - INTERVAL '1 second' WHERE id = $1`, [admin.id])
    expect((await call(pending, 'POST', auth('/verify-2fa'), { code: admin.code() })).statusCode).toBe(200)
  })

  it('recovery codes work once; new ones need a valid code and replace the old', async () => {
    const admin = await enrolled()
    const pending = (await login(admin.email)).accessToken
    const [first, second] = admin.setup.recoveryCodes
    expect((await call(pending, 'POST', auth('/verify-2fa'), { code: first })).statusCode).toBe(200)
    expect((await call(pending, 'POST', auth('/verify-2fa'), { code: first })).statusCode).toBe(401)

    expect((await call(admin.session, 'POST', auth('/2fa/recovery-codes'), { code: second })).statusCode).toBe(400)
    const made = await call(admin.session, 'POST', auth('/2fa/recovery-codes'), { code: admin.code() })
    expect(made.statusCode, made.body).toBe(200)
    const { codes } = made.json().data
    expect(codes).toHaveLength(10)
    expect(JSON.stringify((await row(admin.id)).totp_recovery_codes)).not.toContain(codes[0])
    expect((await call(pending, 'POST', auth('/verify-2fa'), { code: second })).statusCode).toBe(401)
    expect((await call(pending, 'POST', auth('/verify-2fa'), { code: codes[0] })).statusCode).toBe(200)
  })

  it('step-up and disable need a valid code', async () => {
    const admin = await enrolled()
    const step = await call(admin.session, 'POST', auth('/step-up'), { totp_code: admin.code() })
    expect(step.statusCode, step.body).toBe(200)
    expect(step.json().data.step_up_token).toBeTruthy()

    expect((await call(admin.session, 'POST', auth('/2fa/disable'))).statusCode).toBe(400)
    expect((await call(admin.session, 'POST', auth('/2fa/disable'), { code: 'ffffffff' })).statusCode).toBe(400)
    expect((await row(admin.id)).totp_enabled).toBe(true)
    await newWindow(admin.id)
    expect((await call(admin.session, 'POST', auth('/2fa/disable'), { code: admin.code() })).statusCode).toBe(200)
    expect(await row(admin.id)).toMatchObject({ totp_enabled: false, totp_secret: null })
  })

  it('secrets and recovery codes in the earlier storage format keep working', async () => {
    const secret = authenticator.generateSecret()
    const user = await seedAdmin({ secret, recovery: ['deadbeef'] })
    const pending = (await login(user.email)).accessToken
    expect((await call(pending, 'POST', auth('/verify-2fa'), { code: authenticator.generate(secret) })).statusCode).toBe(200)
    expect((await call(pending, 'POST', auth('/verify-2fa'), { code: 'deadbeef' })).statusCode).toBe(200)
    expect((await row(user.id)).totp_recovery_codes).toEqual([])
  })

  it('is not available to customers', async () => {
    const customer = tokenFor(await seedUser(pool))
    expect((await call(customer, 'POST', auth('/2fa/setup'))).statusCode).toBe(403)
    expect((await call(customer, 'POST', auth('/2fa/verify-and-enable'), { code: '123456' })).statusCode).toBe(403)
    expect((await call(customer, 'POST', auth('/2fa/disable'), { code: '123456' })).statusCode).toBe(403)
  })
})
