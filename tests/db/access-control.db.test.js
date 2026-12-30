import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import os from 'node:os'
import fs from 'node:fs/promises'
import path from 'node:path'
import jwt from 'jsonwebtoken'
import { authenticator } from 'otplib'
import bcrypt from 'bcrypt'
import Fastify from 'fastify'
import sharp from 'sharp'
import { io as connect } from 'socket.io-client'
import { DB_TESTS, TEST_ENV, applyTestEnv, makePool, buildTestApp, seedUser, seedVendor, tokenFor, uid } from './harness.js'

describe.skipIf(!DB_TESTS)('access control and sessions (real DB)', () => {
  let app, pool, url, mediaDir
  const clients = []
  const api = '/api/v1'
  const ip = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`
  const call = (method, path_, { token, body, headers } = {}) => app.inject({
    method, url: `${api}${path_}`, remoteAddress: ip(),
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body === undefined ? {} : { payload: body }),
  })
  const claimsOf = (token) => jwt.decode(token)

  beforeAll(async () => {
    mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lndry-media-'))
    applyTestEnv({
      TEST_BYPASS_OTP_PHONES: '*', OTP_RATE_LIMIT_MAX: '1000', SMS_PROVIDER: 'none',
      STORAGE_DRIVER: 'local', MEDIA_DIR: mediaDir, CLOUDINARY_CLOUD_NAME: 'demo-cloud',
      ADMIN_2FA_ENABLED: 'true', DATA_ENCRYPTION_KEY: 'db-test-data-key-0123456789-0123456789',
    })
    pool = makePool()
    app = await buildTestApp()
    await app.listen({ port: 0, host: '127.0.0.1' })
    url = `http://127.0.0.1:${app.server.address().port}`
  }, 60000)
  afterAll(async () => {
    clients.forEach((c) => c.close())
    app?.server.closeAllConnections?.()
    await app?.close()
    await pool?.end()
    if (mediaDir) await fs.rm(mediaDir, { recursive: true, force: true })
  }, 30000)

  const addStaff = (vendorId, userId, role) => pool.query(
    'INSERT INTO vendor_employees (vendor_id, user_id, role) VALUES ($1, $2, $3) RETURNING id', [vendorId, userId, role]
  ).then((r) => r.rows[0].id)

  describe('vendor staff routes stay inside the caller\'s shop', () => {
    let a, b, ownerA, ownerB, staffA, staffRecordB, hq
    const scoped = (user, shop, shopRole) => tokenFor(user, { shopId: shop.id, shopRole, permissions: [] })

    beforeAll(async () => {
      a = await seedVendor(pool, { lat: 22.5, lng: 88.3, withService: false, withSlot: false })
      b = await seedVendor(pool, { lat: 22.6, lng: 88.4, withService: false, withSlot: false })
      ownerA = await seedUser(pool, { role: 'ADMIN' })
      ownerB = await seedUser(pool, { role: 'ADMIN' })
      staffA = await seedUser(pool, { role: 'ADMIN' })
      await addStaff(a.id, ownerA.id, 'VENDOR_OWNER')
      staffRecordB = await addStaff(b.id, ownerB.id, 'VENDOR_OWNER')
      await addStaff(a.id, staffA.id, 'VENDOR_STAFF')
      hq = await seedUser(pool, { role: 'ADMIN' })
      await pool.query("UPDATE users SET platform_role = 'SUPER_ADMIN' WHERE id = $1", [hq.id])
    })

    it('lets an owner use their own shop, with a scoped token or a plain one', async () => {
      for (const token of [scoped(ownerA, a, 'VENDOR_OWNER'), tokenFor(ownerA)]) {
        expect((await call('GET', '/vendor/employees/', { token })).statusCode).toBe(200)
        expect((await call('GET', '/shop-staff/', { token, headers: { 'x-shop-id': a.id } })).statusCode).toBe(200)
        expect((await call('GET', `/vendors/${a.id}/staff/`, { token })).statusCode).toBe(200)
      }
    })

    it('refuses another shop named in the URL, header or body', async () => {
      for (const token of [scoped(ownerA, a, 'VENDOR_OWNER'), tokenFor(ownerA)]) {
        const base = `/vendors/${b.id}/staff`
        const attempts = [
          call('GET', `${base}/`, { token }),
          call('GET', `${base}/${staffRecordB}`, { token }),
          call('PATCH', `${base}/${staffRecordB}`, { token, body: { is_active: false } }),
          call('DELETE', `${base}/${staffRecordB}`, { token }),
          call('POST', `${base}/${staffRecordB}/reset-password`, { token }),
          call('POST', `${base}/`, { token, body: { vendor_id: b.id, user_id: ownerA.id, role: 'VENDOR_STAFF' } }),
          call('GET', '/vendor/employees/', { token, headers: { 'x-shop-id': b.id } }),
          call('POST', '/vendor/employees/', { token, body: { vendor_id: b.id, user_id: ownerA.id, role: 'VENDOR_STAFF' } }),
        ]
        for (const res of await Promise.all(attempts)) {
          expect(res.statusCode).toBe(403)
          expect(res.json().code).toBe('CROSS_SHOP_ACCESS_DENIED')
        }
      }
      // Ids of the other shop's records are not reachable through one's own URL either.
      const own = await call('GET', `/vendors/${a.id}/staff/${staffRecordB}`, { token: scoped(ownerA, a, 'VENDOR_OWNER') })
      expect(own.statusCode).toBe(404)
      const { rows } = await pool.query('SELECT is_active, deleted_at FROM vendor_employees WHERE id = $1', [staffRecordB])
      expect(rows[0]).toEqual({ is_active: true, deleted_at: null })
    })

    it('keeps staff read-only', async () => {
      const token = scoped(staffA, a, 'VENDOR_STAFF')
      expect((await call('GET', '/vendor/employees/', { token })).statusCode).toBe(200)
      const res = await call('DELETE', `/vendor/employees/${staffRecordB}`, { token })
      expect(res.statusCode).toBe(403)
    })

    it('lets platform HQ work on any shop, the URL winning over a stale header', async () => {
      const token = tokenFor(hq, { platform_role: 'SUPER_ADMIN' })
      const res = await call('GET', `/vendors/${b.id}/staff/${staffRecordB}`, { token, headers: { 'x-shop-id': a.id } })
      expect(res.statusCode).toBe(200) 
    })

    it('never treats a shop account without a shop in its token as platform admin', async () => {
      // Tokens that carry no shop.
      const picked = await call('POST', '/auth/select-role', { token: tokenFor(ownerA), body: { role: 'ADMIN' } })
      for (const token of [tokenFor(ownerA), picked.json().data.token]) {
        expect((await call('POST', '/uploads/images', { token })).statusCode).toBe(403)
        expect((await call('DELETE', '/uploads/some-image', { token, body: {} })).statusCode).toBe(403)
      }
      // ...while a real platform admin still passes the same gate.
      const admin = await call('DELETE', '/uploads/local%2Fnothing', { token: tokenFor(hq), body: {} })
      expect(admin.statusCode).not.toBe(403)
    })
  })

  describe('who counts as platform admin', () => {
    it('keeps removed or switched-off shop staff out of admin routes', async () => {
      const shop = await seedVendor(pool, { lat: 22.5, lng: 88.3, withService: false, withSlot: false })
      for (const change of ['deleted_at = NOW()', 'is_active = false']) {
        const former = await seedUser(pool, { role: 'ADMIN' })
        const record = await addStaff(shop.id, former.id, 'VENDOR_OWNER')
        await pool.query(`UPDATE vendor_employees SET ${change} WHERE id = $1`, [record])
        const token = tokenFor(former)
        expect((await call('GET', `/vendors/${shop.id}/staff/`, { token })).statusCode).toBe(403)
        expect((await call('DELETE', '/uploads/local%2Fnothing', { token, body: {} })).statusCode).toBe(403)
      }
    })

    it('keeps an admin with no platform_role and no shop roster working', async () => {
      const shop = await seedVendor(pool, { lat: 22.5, lng: 88.3, withService: false, withSlot: false })
      const token = tokenFor(await seedUser(pool, { role: 'ADMIN' }))
      expect((await call('GET', `/vendors/${shop.id}/staff/`, { token })).statusCode).toBe(200)
      expect((await call('DELETE', '/uploads/local%2Fnothing', { token, body: {} })).statusCode).not.toBe(403)
    })
  })

  describe('delivery proof photo', () => {
    let Repo
    beforeAll(async () => {
      ;({ DeliveryRepository: Repo } = await import('../../src/modules/delivery/delivery.repository.js'))
    })

    it('still takes camera JPEG/PNG and answers 400 or 413 for anything else', async () => {
      const spies = [
        vi.spyOn(Repo.prototype, 'getAssignmentByOrderAndRider').mockResolvedValue({ id: uid() }),
        vi.spyOn(Repo.prototype, 'saveProofPhoto').mockResolvedValue(undefined),
      ]
      const token = tokenFor(await seedUser(pool, { role: 'RIDER' }))
      const send = (bytes, type) => {
        const b = 'x-proof'
        const body = Buffer.concat([
          Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="p.jpg"\r\nContent-Type: ${type}\r\n\r\n`),
          bytes, Buffer.from(`\r\n--${b}--\r\n`),
        ])
        return call('POST', `/delivery/assignments/${uid()}/proof`, { token, body, headers: { 'content-type': `multipart/form-data; boundary=${b}` } })
      }
      const picture = sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } })
      const jpeg = await picture.clone().jpeg().toBuffer()
      const png = await picture.clone().png().toBuffer()
      expect((await send(jpeg, 'image/jpeg')).statusCode).toBe(200)
      expect((await send(png, 'application/octet-stream')).statusCode).toBe(200)
      expect((await send(Buffer.from('plain text, not a picture'), 'image/jpeg')).statusCode).toBe(400)
      expect((await send(Buffer.concat([jpeg, Buffer.alloc(6 * 1024 * 1024)]), 'image/jpeg')).statusCode).toBe(413)
      spies.forEach((s) => s.mockRestore())
    })
  })

  describe('uploads', () => {
    const multipart = (bytes, type = 'image/png') => {
      const b = 'x-test-boundary'
      const body = Buffer.concat([
        Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: ${type}\r\n\r\n`),
        bytes, Buffer.from(`\r\n--${b}--\r\n`),
      ])
      return { body, headers: { 'content-type': `multipart/form-data; boundary=${b}` } }
    }

    it('keeps image upload open to signed-in users but checks the real content', async () => {
      const token = tokenFor(await seedUser(pool))
      const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } }).png().toBuffer()
      expect((await call('POST', '/uploads/image', { token, ...multipart(png) })).statusCode).toBe(200)
      for (const fake of [Buffer.from('<html><body>hello</body></html>'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')]) {
        const res = await call('POST', '/uploads/image', { token, ...multipart(fake) })
        expect(res.statusCode).toBe(400)
      }
      const big = Buffer.concat([png, Buffer.alloc(6 * 1024 * 1024)])
      expect((await call('POST', '/uploads/image', { token, ...multipart(big) })).statusCode).toBe(413)
    })

    it('limits image uploads to 30 a minute per user', async () => {
      const token = tokenFor(await seedUser(pool))
      const codes = []
      for (let i = 0; i < 31; i++) codes.push((await call('POST', '/uploads/image', { token, ...multipart(Buffer.from('not an image at all')) })).statusCode)
      expect(codes.slice(0, 30).every((c) => c === 400)).toBe(true)
      expect(codes[30]).toBe(429)
    })

    it('deletes non-document assets for platform admins only', async () => {
      const token = tokenFor(await seedUser(pool))
      expect((await call('DELETE', '/uploads/local%2Favatars%2Fx', { token, body: {} })).statusCode).toBe(403)
    })

    const upstream = (contentType, body) => vi.spyOn(https, 'get').mockImplementation((u, opts, cb) => {
      const res = Readable.from([Buffer.from(body)])
      res.statusCode = 200
      res.headers = { 'content-type': contentType }
      const req = new EventEmitter()
      req.setTimeout = () => {}
      req.destroy = () => {}
      setImmediate(() => cb(res))
      return req
    })
    const proxy = (target, extra = '') => call('GET', `/uploads/proxy?url=${encodeURIComponent(target)}${extra}`)

    it('serves lottie files from our own cloud, with nosniff', async () => {
      for (const type of ['application/octet-stream', 'application/json', 'application/zip']) {
        const spy = upstream(type, '{"v":1}')
        const res = await proxy('https://res.cloudinary.com/demo-cloud/raw/upload/v1/anim.lottie')
        spy.mockRestore()
        expect(res.statusCode).toBe(200)
        expect(res.headers['x-content-type-options']).toBe('nosniff')
        expect(res.body).toBe('{"v":1}')
      }
      const spy = upstream('application/json', '{}')
      const b64 = await proxy('https://res.cloudinary.com/demo-cloud/raw/upload/v1/anim.json', '&encoding=base64')
      spy.mockRestore()
      expect(b64.json().data.base64).toBe(Buffer.from('{}').toString('base64'))
    })

    it('rate limits the proxy per address', async () => {
      const res = await proxy('https://example.org/a.json')
      expect(res.headers['x-ratelimit-limit']).toBe('300')
    })

    it('refuses other hosts, plain http, other clouds and active content', async () => {
      for (const target of [
        'http://res.cloudinary.com/demo-cloud/raw/upload/a.json',
        'https://evilcloudinary.com/demo-cloud/a.json',
        'https://api.cloudinary.com/demo-cloud/a.json',
        'https://res.cloudinary.com/other-cloud/raw/upload/a.json',
      ]) expect((await proxy(target)).statusCode).toBe(403)
      for (const type of ['text/html', 'image/svg+xml']) {
        for (const extra of ['', '&encoding=base64']) {
          const spy = upstream(type, '<x/>')
          const res = await proxy('https://res.cloudinary.com/demo-cloud/raw/upload/a.json', extra)
          spy.mockRestore()
          expect(res.statusCode).toBe(415)
        }
      }
    })
  })

  describe('sessions', () => {
    let AuthService, AuthRepository, Deletion
    beforeAll(async () => {
      ;({ AuthService } = await import('../../src/modules/auth/auth.service.js'))
      ;({ AuthRepository } = await import('../../src/modules/auth/auth.repository.js'))
      ;({ AccountDeletionService: Deletion } = await import('../../src/modules/admin/account-deletion/account-deletion.service.js'))
    })
    const newPhone = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`
    const login = async (phone, extra = {}) => {
      const sent = await call('POST', '/auth/send-otp', { body: { phone } })
      return call('POST', '/auth/verify-otp', {
        body: { phone, otp: '123456', challenge_id: sent.json().data.challenge_id, ...extra },
      })
    }
    const signIn = async (phone, extra) => (await login(phone, extra)).json().data
    const session = (token) => call('GET', '/auth/session', { token })
    const refresh = (refreshToken) => call('POST', '/auth/refresh-token', { body: { refreshToken } })

    it('puts session_version in every token it issues', async () => {
      const phone = newPhone()
      const first = await signIn(phone)
      expect(claimsOf(first.accessToken).session_version).toBeTypeOf('number')
      expect(claimsOf(first.refreshToken).session_version).toBeTypeOf('number')
      const again = (await refresh(first.refreshToken)).json().data
      expect(claimsOf(again.accessToken).session_version).toBeTypeOf('number')
      const picked = await call('POST', '/auth/select-role', { token: first.accessToken, body: { role: 'CUSTOMER' } })
      expect(claimsOf(picked.json().data.token).session_version).toBeTypeOf('number')

      const shop = await seedVendor(pool, { lat: 22.5, lng: 88.3, withService: false, withSlot: false })
      await addStaff(shop.id, first.user.id, 'VENDOR_OWNER')
      const scopedLogin = await signIn(phone)
      expect(claimsOf(scopedLogin.accessToken)).toMatchObject({ shopId: shop.id, session_version: expect.any(Number) })
      const sel = await call('POST', '/auth/select-shop', { token: scopedLogin.accessToken, body: { vendor_id: shop.id } })
      expect(claimsOf(sel.json().data.token).session_version).toBeTypeOf('number')
    })

    it('keeps a shop owner working on vendor routes after a refresh', async () => {
      const phone = newPhone()
      const { user } = await signIn(phone)
      await pool.query("UPDATE users SET role = 'ADMIN' WHERE id = $1", [user.id])
      const addShop = async () => {
        const shop = await seedVendor(pool, { lat: 22.5, lng: 88.3, withService: false, withSlot: false })
        await addStaff(shop.id, user.id, 'VENDOR_OWNER')
        return shop
      }
      const mine = await addShop()
      let { refreshToken } = await signIn(phone)
      // The second round has two shops: the app names one with each request.
      for (const headers of [{}, { 'x-shop-id': mine.id }]) {
        const next = (await refresh(refreshToken)).json().data
        refreshToken = next.refreshToken
        for (const path_ of ['/vendor/employees/', '/vendor/orders']) {
          const res = await call('GET', path_, { token: next.accessToken, headers })
          expect([path_, res.statusCode]).toEqual([path_, 200])
        }
        if (!headers['x-shop-id']) await addShop()
      }
    })

    it('ends only the signed-out device, and everything with all:true', async () => {
      const phone = newPhone()
      const one = await signIn(phone)
      const two = await signIn(phone)
      const old = tokenFor({ id: one.user.id, phone, role: 'CUSTOMER' }) // no session_version claim
      expect((await session(old)).statusCode).toBe(200)

      expect((await call('POST', '/auth/logout', { token: one.accessToken, body: { refreshToken: one.refreshToken } })).statusCode).toBe(200)
      expect((await session(one.accessToken)).json().code).toBe('SESSION_INVALID')
      expect((await refresh(one.refreshToken)).statusCode).toBe(401)
      expect((await session(two.accessToken)).statusCode).toBe(200)
      expect((await session(old)).statusCode).toBe(200)

      expect((await call('POST', '/auth/logout', { token: two.accessToken, body: { all: true } })).statusCode).toBe(200)
      for (const token of [two.accessToken, old]) expect((await session(token)).statusCode).toBe(401)
      expect((await refresh(two.refreshToken)).statusCode).toBe(401)
      const next = await signIn(phone)
      expect((await session(next.accessToken)).statusCode).toBe(200)
    })

    it('refuses missing, inactive, blocked and re-versioned accounts', async () => {
      const gone = tokenFor({ id: uid(), phone: newPhone(), role: 'CUSTOMER' })
      expect((await session(gone)).json().code).toBe('SESSION_INVALID')

      const one = await signIn(newPhone())
      await pool.query('UPDATE users SET session_version = session_version + 1 WHERE id = $1', [one.user.id])
      expect((await session(one.accessToken)).statusCode).toBe(401)
      expect((await refresh(one.refreshToken)).statusCode).toBe(401)

      const two = await signIn(newPhone())
      await pool.query('UPDATE users SET is_active = false WHERE id = $1', [two.user.id])
      expect((await session(two.accessToken)).json().code).toBe('SESSION_INVALID')
      expect((await refresh(two.refreshToken)).statusCode).toBe(401)

      const three = await signIn(newPhone())
      await pool.query('UPDATE users SET is_blocked = true WHERE id = $1', [three.user.id])
      const res = await session(three.accessToken)
      expect(res.statusCode).toBe(403)
      expect(res.json().code).toBe('ACCOUNT_BLOCKED')
    })

    it('treats an ended session as anonymous where signing in is optional', async () => {
      const { default: authPlugin } = await import('../../src/plugins/auth.plugin.js')
      const mini = Fastify()
      await mini.register(authPlugin)
      mini.get('/optional', async (request) => {
        try { await request.jwtVerify() } catch { /* anonymous */ }
        return { user: request.user?.id ?? null }
      })
      const user = await seedUser(pool)
      const who = async () => (await mini.inject({ url: '/optional', headers: { authorization: `Bearer ${tokenFor(user)}` } })).json().user
      expect(await who()).toBe(user.id)
      await pool.query('UPDATE users SET is_active = false WHERE id = $1', [user.id])
      expect(await who()).toBe(null)
      await mini.close()
    })

    it('existing_only never creates an account', async () => {
      const phone = newPhone()
      const res = await login(phone, { existing_only: true })
      expect(res.statusCode).toBe(404)
      expect(res.json().code).toBe('ACCOUNT_NOT_FOUND')
      expect((await pool.query('SELECT 1 FROM users WHERE phone = $1', [phone])).rowCount).toBe(0)
      await signIn(phone)
      expect((await login(phone, { existing_only: true })).statusCode).toBe(200)
    })

    it('restores an account waiting for deletion only when asked, after a valid OTP', async () => {
      const phone = newPhone()
      const first = await signIn(phone)
      const { user } = first
      await new Deletion()._scheduleNow(user.id, { reason: 'test', source: 'APP' }, { userId: user.id })
      expect((await session(first.accessToken)).statusCode).toBe(401)

      const sent = await call('POST', '/auth/send-otp', { body: { phone } })
      const wrong = await call('POST', '/auth/verify-otp', { body: { phone, otp: '000000', challenge_id: sent.json().data.challenge_id, restore: true } })
      expect(wrong.json().code).toBe('INVALID_OTP')

      const res = await login(phone)
      expect(res.statusCode).toBe(400)
      expect(res.json().code).toBe('ACCOUNT_DELETION_SCHEDULED')
      expect(res.json().data.scheduled_deletion_at).toBeTruthy()

      const back = await login(phone, { restore: true })
      expect(back.statusCode).toBe(200)
      expect((await session(back.json().data.accessToken)).statusCode).toBe(200)
      const { rows } = await pool.query('SELECT is_active, deletion_scheduled_at FROM users WHERE id = $1', [user.id])
      expect(rows[0]).toEqual({ is_active: true, deletion_scheduled_at: null })
    })

    it('confirmOtp checks and consumes the code without signing in or creating anyone', async () => {
      const phone = newPhone()
      const service = new AuthService(new AuthRepository())
      const sent = await call('POST', '/auth/send-otp', { body: { phone } })
      const challenge = sent.json().data.challenge_id
      expect((await service.confirmOtp(phone, challenge, '000000')).success).toBe(false)
      expect(await service.confirmOtp(phone, challenge, '123456')).toEqual({ success: true, message: 'OTP verified' })
      expect((await service.confirmOtp(phone, challenge, '123456')).success).toBe(false)
      expect((await pool.query('SELECT 1 FROM users WHERE phone = $1', [phone])).rowCount).toBe(0)
    })

    const socket = (token) => new Promise((resolve) => {
      const c = connect(url, { reconnection: false, timeout: 4000, auth: { token }, transports: ['websocket'] })
      clients.push(c)
      c.on('connect', () => resolve({ c, result: 'connected' }))
      c.on('connect_error', (error) => resolve({ c, result: 'rejected', error }))
    })

    it('sockets follow the session: refused when ended, dropped on sign-out everywhere', async () => {
      const one = await signIn(newPhone())
      const live = await socket(one.accessToken)
      expect(live.result).toBe('connected')
      const dropped = new Promise((resolve) => live.c.on('disconnect', resolve))
      await call('POST', '/auth/logout', { token: one.accessToken, body: { all: true } })
      expect(await dropped).toBe('io server disconnect')
      expect((await socket(one.accessToken)).error.message).toContain('SESSION_INVALID')

      const two = await signIn(newPhone())
      await pool.query('UPDATE users SET is_blocked = true WHERE id = $1', [two.user.id])
      const blocked = await socket(two.accessToken)
      expect(blocked.result).toBe('rejected')
      expect(blocked.error.message).toContain('SESSION_INVALID')
      expect(blocked.error.data).toEqual({ code: 'ACCOUNT_BLOCKED' })

      const three = await signIn(newPhone())
      await pool.query('UPDATE users SET is_active = false WHERE id = $1', [three.user.id])
      const inactive = await socket(three.accessToken)
      expect(inactive.error.message).toContain('SESSION_INVALID')
      expect(inactive.error.data).toEqual({ code: 'SESSION_INVALID' })

      const expired = jwt.sign({ id: two.user.id, role: 'CUSTOMER', exp: 1 }, TEST_ENV.JWT_ACCESS_SECRET)
      expect((await socket(expired)).error.message).not.toContain('SESSION_INVALID')
    })
  })

  describe('app sign-in never gives platform-admin rights', () => {
    const password = 'Correct-Horse-9!'
    let shop
    beforeAll(async () => {
      shop = await seedVendor(pool, { lat: 22.5, lng: 88.3, withService: false, withSlot: false })
    })
    const newPhone = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`
    const otpLogin = async (phone) => {
      const sent = await call('POST', '/auth/send-otp', { body: { phone } })
      return (await call('POST', '/auth/verify-otp', { body: { phone, otp: '123456', challenge_id: sent.json().data.challenge_id } })).json().data
    }
    const account = async ({ platformRole = null, shopRole = null } = {}) => {
      const phone = newPhone()
      const email = `a${phone}@example.test`
      const { rows: [user] } = await pool.query(
        `INSERT INTO users (phone, name, role, email, password_hash, platform_role)
         VALUES ($1, 'Test', 'ADMIN', $2, $3, $4) RETURNING id`,
        [phone, email, await bcrypt.hash(password, 4), platformRole])
      if (shopRole) await pool.query('INSERT INTO vendor_employees (vendor_id, user_id, role) VALUES ($1, $2, $3)', [shop.id, user.id, shopRole])
      return { id: user.id, phone, email }
    }
    const isAdminToken = async (token) => {
      const claims = claimsOf(token)
      const res = await call('DELETE', '/uploads/local%2Fnothing', { token, body: {} })
      return Boolean(claims.platform_role) || res.statusCode !== 403
    }
    const otpSocket = (token) => new Promise((resolve) => {
      const c = connect(url, { reconnection: false, timeout: 4000, auth: { token }, transports: ['websocket'] })
      clients.push(c)
      c.on('connect_error', () => resolve({ connected: false, hq: false }))
      c.on('connect', () => setTimeout(() => {
        const rooms = app.io.sockets.sockets.get(c.id)?.rooms
        resolve({ connected: true, hq: Boolean(rooms?.has('hq:global')) })
      }, 50))
    })
    /** Every token an app can get from one OTP sign-in. */
    const appTokens = async (who) => {
      const first = await otpLogin(who.phone)
      const access = first.accessToken
      const tokens = [access]
      const again = await call('POST', '/auth/refresh-token', { body: { refreshToken: first.refreshToken } })
      tokens.push(again.json().data.accessToken)
      for (const body of [{ role: 'ADMIN' }, { role: 'ADMIN', vendor_id: shop.id }]) {
        const res = await call('POST', '/auth/select-role', { token: access, body })
        if (res.statusCode === 200) tokens.push(res.json().data.token)
      }
      const picked = await call('POST', '/auth/select-shop', { token: access, body: { vendor_id: shop.id } })
      if (picked.statusCode === 200) tokens.push(picked.json().data.token)
      return tokens
    }

    it('gives a platform admin no admin rights after OTP sign-in', async () => {
      for (const who of [await account({ platformRole: 'SUPER_ADMIN' }), await account(), await account({ platformRole: 'ADMIN', shopRole: 'VENDOR_OWNER' })]) {
        const tokens = await appTokens(who)
        expect(tokens.length).toBeGreaterThanOrEqual(3)
        for (const token of tokens) {
          expect(claimsOf(token).role).not.toBe('ADMIN')
          expect(await isAdminToken(token)).toBe(false)
          const live = await otpSocket(token)
          expect([live.connected, live.hq]).toEqual([true, false])
        }
      }
    })

    it('keeps the shop side working for an admin who is also on a roster', async () => {
      const who = await account({ platformRole: 'ADMIN', shopRole: 'VENDOR_OWNER' })
      const [signIn_, refreshed] = await appTokens(who)
      for (const token of [signIn_, refreshed]) {
        for (const path_ of ['/vendor/employees/', '/vendor/orders']) {
          expect([path_, (await call('GET', path_, { token })).statusCode]).toEqual([path_, 200])
        }
      }
    })

    it('does not accept an app token for the second login step or a step-up', async () => {
      const who = await account({ platformRole: 'SUPER_ADMIN' })
      const { accessToken: token } = await otpLogin(who.phone)
      for (const [path_, body] of [['/verify-2fa', { code: '123456' }], ['/step-up', { totp_code: '123456' }]]) {
        const res = await call('POST', `/admin/auth${path_}`, { token, body })
        expect([path_, res.statusCode]).toEqual([path_, 403])
      }
    })

    it('issues ordinary roles on refresh for a platform admin', async () => {
      const who = await account({ platformRole: 'SUPER_ADMIN' })
      const old = jwt.sign({ id: who.id, phone: who.phone, role: 'ADMIN' }, TEST_ENV.JWT_REFRESH_SECRET, { expiresIn: '1d' })
      const { storeRefreshToken } = await import('../../src/modules/auth/refresh-token-store.js')
      await storeRefreshToken(who.id, old)
      const next = (await call('POST', '/auth/refresh-token', { body: { refreshToken: old } })).json().data
      expect(claimsOf(next.accessToken).role).toBe('CUSTOMER')
      expect(claimsOf(next.refreshToken).role).toBe('CUSTOMER')
    })

    it('keeps the dashboard password login as platform admin', async () => {
      const who = await account({ platformRole: 'SUPER_ADMIN' })
      const res = await call('POST', '/admin/auth/login', { body: { email: who.email, password } })
      const token = res.json().data.accessToken
      expect(claimsOf(token)).toMatchObject({ role: 'ADMIN', platform_role: 'SUPER_ADMIN' })
      expect(await isAdminToken(token)).toBe(true)

      // With an authenticator enrolled: password, then code, then platform admin.
      const setup = (await call('POST', '/admin/auth/2fa/setup', { token, body: {} })).json().data
      const enabled = await call('POST', '/admin/auth/2fa/verify-and-enable', { token, body: { code: authenticator.generate(setup.secret) } })
      expect(enabled.statusCode).toBe(200)
      const pending = (await call('POST', '/admin/auth/login', { body: { email: who.email, password } })).json().data.accessToken
      const done = await call('POST', '/admin/auth/verify-2fa', {
        token: pending, body: { code: authenticator.clone({ epoch: Date.now() + 30_000 }).generate(setup.secret) },
      })
      expect(done.statusCode).toBe(200)
      expect(await isAdminToken(done.json().data.accessToken)).toBe(true)
    })

    it('keeps two-factor settings and avatar uploads to the right caller and content', async () => {
      const who = await account({ platformRole: 'SUPER_ADMIN' })
      for (const token of await appTokens(who)) {
        for (const path of ['setup', 'verify-and-enable', 'disable', 'recovery-codes']) {
          const res = await call('POST', `/admin/auth/2fa/${path}`, { token, body: { code: '123456' } })
          expect(res.statusCode, path).toBe(403)
        }
      }
      const bd = 'XX'
      const res = await app.inject({
        method: 'PUT', url: '/api/v1/users/me/avatar',
        headers: { authorization: `Bearer ${(await appTokens(who))[0]}`, 'content-type': `multipart/form-data; boundary=${bd}` },
        payload: `--${bd}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nnot an image\r\n--${bd}--\r\n`,
      })
      expect(res.statusCode).toBe(400)
    })

    it('leaves shop owners and staff as before', async () => {
      for (const shopRole of ['VENDOR_OWNER', 'VENDOR_STAFF']) {
        const tokens = await appTokens(await account({ shopRole }))
        expect(tokens.length).toBe(5)
        for (const token of tokens) {
          expect(claimsOf(token).role).toBe('ADMIN')
          const res = await call('GET', '/vendor/employees/', { token })
          expect(res.statusCode).toBe(200)
        }
      }
    })
  })

  describe('startup diagnostics endpoint', () => {
    const diag = (body) => app.inject({ method: 'POST', url: '/health/diag', remoteAddress: ip(), payload: body })
    it('accepts the partner app checkpoints and refuses oversized bodies', async () => {
      expect((await diag({ app: 'vendor', sessionId: '1700000000000', step: 'main_start', extra: { method: 'GET', path: '/x', status: 200 } })).statusCode).toBe(204)
      expect((await diag({ app: 'vendor', step: 'x'.repeat(5000) })).statusCode).toBe(413)
      expect((await diag({ app: 'vendor', step: 'main_start' })).headers['x-ratelimit-limit']).toBe('120')
    })
  })
})
