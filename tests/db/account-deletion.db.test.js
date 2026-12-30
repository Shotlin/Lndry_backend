import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { DB_TESTS, applyTestEnv, makePool, seedUser, seedVendor, tokenFor, buildTestApp, uid } from './harness.js'

/** Account deletion end to end on a real PostgreSQL: blockers, restore, erasure. */
describe.skipIf(!DB_TESTS)('account deletion (real database)', () => {
  let app, pool, worker, Deletion, InvoicesService, env

  beforeAll(async () => {
    applyTestEnv({ TEST_BYPASS_OTP_PHONES: '*', SMS_PROVIDER: 'none' })
    pool = makePool()
    app = await buildTestApp()
    worker = await import('../../src/workers/account-deletion.worker.js')
    ;({ AccountDeletionService: Deletion } = await import('../../src/modules/admin/account-deletion/account-deletion.service.js'))
    ;({ InvoicesService } = await import('../../src/modules/invoices/invoices.service.js'))
    ;({ env } = await import('../../src/config/env.js'))
    // Requests left over from earlier runs would be picked up by the worker.
    await pool.query("UPDATE account_deletion_requests SET status = 'REJECTED' WHERE status IN ('PENDING','APPROVED')")
  }, 60000)
  afterAll(async () => { await app?.close(); await pool?.end() }, 30000)

  const ip = () => `10.${1 + Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`
  const call = (method, url, { token, body } = {}) => app.inject({
    method, url: `/api/v1${url}`, payload: body, remoteAddress: ip(),
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })
  const q = async (sql, params) => (await pool.query(sql, params)).rows
  const one = async (sql, params) => (await q(sql, params))[0]
  const newPhone = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`
  const sendOtp = async (phone) => (await call('POST', '/auth/send-otp', { body: { phone } })).json().data.challenge_id
  const deleteMe = async (user, extra = {}) => call('POST', '/privacy/deletion', {
    token: tokenFor(user), body: { challenge_id: await sendOtp(user.phone), otp: '123456', ...extra },
  })
  const webDelete = async (phone, otp = '123456') => call('POST', '/privacy/deletion/web', {
    body: { phone, challenge_id: await sendOtp(phone), otp },
  })
  const makeDue = (userId) => q(
    "UPDATE account_deletion_requests SET scheduled_deletion_at = NOW() - INTERVAL '1 minute' WHERE user_id = $1 AND status = 'APPROVED'", [userId])
  const admin = async () => tokenFor(await seedUser(pool, { role: 'ADMIN', name: 'Deletion Admin' }))
  const own = (vendorId, userId, role = 'VENDOR_OWNER') =>
    q('INSERT INTO vendor_employees (user_id, vendor_id, role) VALUES ($1, $2, $3)', [userId, vendorId, role])
  const shop = () => seedVendor(pool, { lat: 19.07, lng: 72.87 })

  async function order(userId, vendorId, status = 'DELIVERED', { address = {}, riderId = null, notes = null } = {}) {
    return one(
      `INSERT INTO orders (order_number, user_id, vendor_id, rider_id, status, items, subtotal, total_amount, delivery_address, delivery_notes)
       VALUES ($1, $2, $3, $4, $5, '[]', 160, 160, $6, $7) RETURNING id, order_number`,
      [`T-${uid().slice(0, 12)}`, userId, vendorId, riderId, status, JSON.stringify(address), notes])
  }

  /** Every place (table.column) where `needle` still appears, outside the locked archive. */
  async function findEverywhere(needle) {
    const columns = await q(
      `SELECT c.table_name, c.column_name FROM information_schema.columns c
         JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'retained_records'
          AND c.data_type IN ('text','character varying','character','json','jsonb','ARRAY')`)
    const found = []
    for (const { table_name: table, column_name: column } of columns) {
      const hit = await one(`SELECT 1 FROM "${table}" WHERE strpos("${column}"::text, $1) > 0 LIMIT 1`, [needle])
      if (hit) found.push(`${table}.${column}`)
    }
    return found
  }

  it('counts retention from the end of the Indian financial year', async () => {
    const { afterFinancialYear } = await import('../../src/modules/admin/account-deletion/account-deletion.erase.js')
    // 31 March 2027 23:59 IST is still FY 2026-27; a minute later is FY 2027-28.
    expect(afterFinancialYear('2027-03-31T18:29:00Z', 8).toISOString()).toBe('2035-03-31T18:30:00.000Z')
    expect(afterFinancialYear('2027-03-31T18:31:00Z', 8).toISOString()).toBe('2036-03-31T18:30:00.000Z')
  })

  describe('confirming with an OTP', () => {
    it('refuses a wrong code and changes nothing', async () => {
      const user = await seedUser(pool)
      const res = await call('POST', '/privacy/deletion', {
        token: tokenFor(user), body: { challenge_id: await sendOtp(user.phone), otp: '000000' },
      })
      expect(res.statusCode).toBe(400)
      expect(res.json().code).toBe('INVALID_OTP')
      expect((await one('SELECT is_active FROM users WHERE id = $1', [user.id])).is_active).toBe(true)
    })

    it('schedules 30 days out, signs out everywhere and removes push tokens', async () => {
      const user = await seedUser(pool)
      await q(`INSERT INTO devices (user_id, device_id, platform, fcm_token) VALUES ($1, 'd1', 'android', 'tok-1')`, [user.id])
      const token = tokenFor(user)
      const res = await deleteMe(user, { reason: 'moving away' })
      expect(res.statusCode).toBe(201)
      expect(res.json().data.status).toBe('SCHEDULED')
      const days = (new Date(res.json().data.scheduled_deletion_at) - Date.now()) / 86400000
      expect(days).toBeGreaterThan(29.9)
      expect(days).toBeLessThan(30.1)
      expect((await call('GET', '/privacy/consents', { token })).statusCode).toBe(401)
      expect(await q('SELECT 1 FROM devices WHERE user_id = $1', [user.id])).toHaveLength(0)
    })

    it('does not let an admin account delete itself', async () => {
      const boss = await seedUser(pool, { role: 'ADMIN' })
      expect((await deleteMe(boss)).statusCode).toBe(403)
      expect((await call('DELETE', '/auth/account', { token: tokenFor(boss) })).statusCode).toBe(403)
    })
  })

  describe('what must be finished first', () => {
    const blockedWith = async (user, code) => {
      const res = await deleteMe(user)
      expect(res.statusCode).toBe(409)
      expect(res.json().code).toBe('DELETION_BLOCKED')
      expect(res.json().data.blockers.map((b) => b.code)).toContain(code)
      const status = await call('GET', '/privacy/deletion', { token: tokenFor(user) })
      expect(status.json().data.status).toBe('NONE')
      expect(status.json().data.blockers.map((b) => b.code)).toContain(code)
    }

    it('an order in progress', async () => {
      const user = await seedUser(pool)
      await order(user.id, (await shop()).id, 'PROCESSING')
      await blockedWith(user, 'ACTIVE_ORDERS')
    })

    it('a captain job in progress', async () => {
      const captain = await seedUser(pool, { role: 'RIDER' })
      const customer = await seedUser(pool)
      await order(customer.id, (await shop()).id, 'PICKED_UP', { riderId: captain.id })
      await blockedWith(captain, 'ACTIVE_JOBS')
    })

    it("an order still at the owner's laundry", async () => {
      const owner = await seedUser(pool)
      const vendor = await shop()
      await own(vendor.id, owner.id)
      await order((await seedUser(pool)).id, vendor.id, 'PROCESSING')
      await blockedWith(owner, 'VENDOR_ACTIVE_ORDERS')
    })

    it('a payout still pending', async () => {
      const owner = await seedUser(pool)
      const vendor = await shop()
      await own(vendor.id, owner.id)
      await q(
        `INSERT INTO shop_financials (vendor_id, period_type, period_start, period_end, gross_revenue, net_revenue, total_orders,
           avg_order_value, platform_commission, delivery_costs, refund_amount, payout_amount, payout_status, attempt_count)
         VALUES ($1, 'DAILY', CURRENT_DATE, CURRENT_DATE, 100, 90, 1, 100, 10, 0, 0, 90, 'PENDING', 0)`, [vendor.id])
      await blockedWith(owner, 'VENDOR_PENDING_PAYOUT')
    })
  })

  describe('changing your mind', () => {
    it('restores the account and the laundry exactly', async () => {
      const owner = await seedUser(pool)
      const vendor = await shop()
      await own(vendor.id, owner.id)
      const flags = () => one('SELECT is_active, is_open, marketplace_published FROM vendors WHERE id = $1', [vendor.id])
      const before = await flags()

      expect((await deleteMe(owner)).statusCode).toBe(201)
      expect(await flags()).toEqual({ is_active: false, is_open: false, marketplace_published: false })

      expect((await Deletion.cancelForUser(owner.id)).success).toBe(true)
      expect(await flags()).toEqual(before)
      const row = await one('SELECT is_active, deletion_scheduled_at FROM users WHERE id = $1', [owner.id])
      expect(row).toEqual({ is_active: true, deletion_scheduled_at: null })
      const { session_version: version } = await one('SELECT session_version FROM users WHERE id = $1', [owner.id])
      const now = await call('GET', '/privacy/deletion', { token: tokenFor(owner, { session_version: version }) })
      expect(now.json().data.status).toBe('NONE')
    })

    it('an admin can cancel it too, on both paths', async () => {
      for (const path of ['account-deletion-requests', 'account-deletion']) {
        const user = await seedUser(pool)
        await deleteMe(user)
        const { id } = await one("SELECT id FROM account_deletion_requests WHERE user_id = $1 AND status = 'APPROVED'", [user.id])
        expect((await call('POST', `/admin/${path}/${id}/cancel`, { token: tokenFor(user) })).statusCode).not.toBe(200)
        const res = await call('POST', `/admin/${path}/${id}/cancel`, { token: await admin() })
        expect(res.statusCode).toBe(200)
        expect((await one('SELECT is_active FROM users WHERE id = $1', [user.id])).is_active).toBe(true)
      }
    })
  })

  describe('promotional messages outside campaigns', () => {
    it('are refused after marketing is withdrawn, and sent otherwise', async () => {
      const user = await seedUser(pool)
      const boss = await admin()
      const notify = () => call('POST', `/admin/customers/${user.id}/notify`, { token: boss, body: { title: 'Offer', body: 'Half price' } })
      expect((await notify()).statusCode).toBe(200)
      await q(`INSERT INTO user_consents (user_id, purpose, granted, notice_version, lang, audience) VALUES ($1, 'MARKETING', false, 'v', 'en', 'CUSTOMER')`, [user.id])
      const refused = await notify()
      expect(refused.statusCode).toBe(409)
      expect(refused.json().code).toBe('MARKETING_OPTED_OUT')

      const { OrderRecoveryService } = await import('../../src/modules/admin/order-recovery/order-recovery.service.js')
      const recovery = new OrderRecoveryService({ findById: async () => ({ user: { id: user.id } }) })
      expect((await recovery.sendReminder(uid(), { title: 't', body: 'b' }, null, null)).code).toBe('MARKETING_OPTED_OUT')

    })
  })

  describe('the website form', () => {
    it('says nothing about an account until the OTP is right, and creates none', async () => {
      const phone = newPhone()
      const wrong = await webDelete(phone, '000000')
      expect(wrong.statusCode).toBe(400)
      expect(wrong.json().code).toBe('INVALID_OTP')
      const right = await webDelete(phone)
      expect(right.statusCode).toBe(404)
      expect(right.json().code).toBe('ACCOUNT_NOT_FOUND')
      expect(await q('SELECT 1 FROM users WHERE phone = $1', [phone])).toHaveLength(0)
    })

    it('schedules an existing account, and answers a blocked one like the app does', async () => {
      const user = await seedUser(pool)
      const res = await webDelete(user.phone)
      expect(res.statusCode).toBe(201)
      expect(res.json().data).toMatchObject({ status: 'SCHEDULED' })
      const { source } = await one('SELECT source FROM account_deletion_requests WHERE user_id = $1', [user.id])
      expect(source).toBe('WEB')

      const busy = await seedUser(pool)
      await order(busy.id, (await shop()).id, 'PROCESSING')
      const blocked = await webDelete(busy.phone)
      expect(blocked.statusCode).toBe(409)
      expect(blocked.json().data.blockers[0].code).toBe('ACTIVE_ORDERS')
    })

    it('limits the attempts per phone number, whatever the address', async () => {
      const phone = newPhone()
      const codes = []
      for (let i = 0; i < 6; i++) {
        const res = await call('POST', '/privacy/deletion/web', { body: { phone, challenge_id: uid(), otp: '000000' } })
        codes.push(res.statusCode)
      }
      expect(codes.slice(0, 5)).toEqual([400, 400, 400, 400, 400])
      expect(codes[5]).toBe(429)
    })
  })

  describe('older apps keep working', () => {
    it('POST and GET /customer/account-deletion keep their shape; the worker approves after 24 hours', async () => {
      const user = await seedUser(pool)
      const made = await call('POST', '/customer/account-deletion', { token: tokenFor(user), body: { reason: 'old app' } })
      expect(made.statusCode).toBe(201)
      expect(made.json().data).toMatchObject({ status: 'PENDING', reason: 'old app', scheduledDeletionAt: null })
      const got = await call('GET', '/customer/account-deletion', { token: tokenFor(user) })
      expect(got.json().data.id).toBe(made.json().data.id)

      expect(await worker.approvePendingDeletions()).toBe(0)
      await q("UPDATE account_deletion_requests SET requested_at = NOW() - INTERVAL '25 hours' WHERE user_id = $1", [user.id])
      expect(await worker.approvePendingDeletions()).toBe(1)
      const row = await one('SELECT is_active, deletion_scheduled_at FROM users WHERE id = $1', [user.id])
      expect(row.is_active).toBe(false)
      expect(row.deletion_scheduled_at).toBeTruthy()
    })

    for (const url of ['/auth/account', '/customer/account']) {
      it(`DELETE ${url} answers as before, signs out and starts the same process`, async () => {
        const user = await seedUser(pool)
        const token = tokenFor(user, { session_version: 1 })
        const res = await call('DELETE', url, { token })
        expect(res.statusCode).toBe(200)
        expect(res.json()).toMatchObject({ success: true })
        expect((await call('GET', '/customer/account-deletion', { token })).statusCode).toBe(401)
        const rows = await q('SELECT status, source FROM account_deletion_requests WHERE user_id = $1', [user.id])
        expect(rows).toEqual([{ status: 'PENDING', source: 'LEGACY' }])
      })
    }
  })

  describe('erasure after 30 days', () => {
    it('leaves no phone, name or address anywhere, keeps money and other people intact', async () => {
      const tag = uid().slice(0, 8)
      const name = `Zephyrine Quillfeather ${tag}`
      const line1 = `77 Marigold Crescent ${tag}`
      const email = `zq-${tag}@example.test`
      const user = await seedUser(pool, { name })
      const phone = user.phone
      const address = { address_line1: line1, city: 'Kolkata', pincode: '700001', lat: 22.5, lng: 88.3 }
      const vendor = await shop()
      const owner = await seedUser(pool, { name: 'Shop Keeper' })
      await own(vendor.id, owner.id)

      const neighbour = await seedUser(pool, { name: `Neighbour ${tag}` })
      const neighbourLine = `12 Other Road ${tag}`
      await q(`INSERT INTO addresses (user_id, address_line1, city, pincode) VALUES ($1, $2, 'Kolkata', '700001')`, [neighbour.id, neighbourLine])
      const neighbourOrder = await order(neighbour.id, vendor.id, 'DELIVERED', { address: { address_line1: neighbourLine } })

      await q('UPDATE users SET email = $2, birthday = $3 WHERE id = $1', [user.id, email, '1990-01-02'])
      const addressId = (await one(
        `INSERT INTO addresses (user_id, address_line1, city, pincode) VALUES ($1, $2, 'Kolkata', '700001') RETURNING id`,
        [user.id, line1])).id
      const mine = await order(user.id, vendor.id, 'DELIVERED', { address, notes: `Call ${phone}` })
      await q('INSERT INTO order_events (order_id, new_status, note) VALUES ($1, $2, $3)', [mine.id, 'DELIVERED', `Handed to ${name}`])
      await q('INSERT INTO reviews (user_id, order_id, rating, comment) VALUES ($1, $2, 5, $3)', [user.id, mine.id, `I am ${name}`])
      const draft = (await one(
        `INSERT INTO order_drafts (user_id, vendor_id, address_id, garment_lines, payable_amount_paise, snapshot)
         VALUES ($1, $2, $3, '[]', 100, $4) RETURNING id`,
        [user.id, vendor.id, addressId, JSON.stringify({ address })])).id
      await q(
        `INSERT INTO payments (user_id, order_draft_id, amount, status, metadata) VALUES ($1, $2, 160, 'PAID', $3)`,
        [user.id, draft, JSON.stringify({ contact: `+91${phone}`, email, note: 'x' })])
      await q('INSERT INTO notifications (user_id, title, body) VALUES ($1, $2, $3)', [user.id, 'Hi', name])
      await q('INSERT INTO notifications (user_id, title, body, data) VALUES ($1, $2, $3, $4)',
        [owner.id, 'New order', `${name}, ${line1}, ${phone}`, JSON.stringify({ orderId: mine.id })])
      await q(`INSERT INTO audit_logs (actor_user_id, target_type, target_id, action, after) VALUES ($1, 'user', $1, 'profile_updated', $2)`,
        [user.id, JSON.stringify({ name, phone, address_line1: line1, email })])
      await q(`INSERT INTO admin_activity_log (admin_id, action, entity_type, entity_id, new_value) VALUES ($1, 'view', 'user', $2, $3)`,
        [owner.id, user.id, JSON.stringify({ name, phone })])
      await q(
        `INSERT INTO store_orders (vendor_id, customer_user_id, pos_order_id, items, subtotal_paise, discount_paise, tax_paise,
           total_paise, status, delivery_address, notes)
         VALUES ($1, $2, $3, '[]', 100, 0, 0, 100, 'DELIVERED', $4, $5)`,
        [vendor.id, user.id, `P-${tag}`, line1, `${name} ${phone}`])
      await q('INSERT INTO vendor_customer_profiles (vendor_id, customer_user_id, display_name, email, notes) VALUES ($1, $2, $3, $4, $5)',
        [vendor.id, user.id, name, email, phone])
      await q(`INSERT INTO vendor_customer_addresses (vendor_id, customer_user_id, label, address_line1) VALUES ($1, $2, 'Home', $3)`,
        [vendor.id, user.id, line1])
      await q(
        `INSERT INTO vendor_customer_ledger (vendor_id, customer_name, customer_phone, entry_type, debit_paise, credit_paise, entry_date, created_by)
         VALUES ($1, $2, $3, 'INVOICE_DEBIT', 500, 0, CURRENT_DATE, $4)`, [vendor.id, name, `+91 ${phone}`, owner.id])
      await q(
        `INSERT INTO vendor_support_tickets (vendor_id, user_id, ticket_ref, title, description, category, status, priority)
         VALUES ($1, $2, $3, $4, $5, 'OTHER', 'OPEN', 'LOW')`, [vendor.id, user.id, `TK-${tag}`, name, `${line1} ${phone}`])
      await q(
        `INSERT INTO partner_leads (source, external_lead_id, full_name, business_name, email, phone, city, service_area, services, business_type,
           years_in_business, estimated_monthly_orders, privacy_consent, source_submitted_at, received_at, last_received_at, received_count, state)
         VALUES ('website-partners', gen_random_uuid(), $1, 'Wash Co', $2, $3, 'Kolkata', 'Salt Lake', '[]', 'laundry', '1-2', '10-20', true,
           NOW(), NOW(), NOW(), 1, 'RECEIVED')`, [name, email, `+91${phone}`])
      await q(`INSERT INTO privacy_nominees (user_id, name, phone, relation) VALUES ($1, 'Kin', '9000000000', 'sibling')`, [user.id])

      const invoices = new InvoicesService()
      const issued = await invoices.getOrIssueForCustomer(user.id, mine.id)

      for (const needle of [phone, name, line1, email]) expect((await findEverywhere(needle)).length).toBeGreaterThan(0)

      expect((await deleteMe({ ...user })).statusCode).toBe(201)
      expect(await worker.processDueAccountDeletions()).toBe(0) // still inside the 30 days
      await makeDue(user.id)
      expect(await worker.processDueAccountDeletions()).toBe(1)

      for (const needle of [phone, name, line1, email]) expect(await findEverywhere(needle)).toEqual([])
      const gone = await one('SELECT phone, name, email, birthday, anonymized_at FROM users WHERE id = $1', [user.id])
      expect(gone).toMatchObject({ name: 'Deleted User', email: null, birthday: null })
      expect(gone.anonymized_at).toBeTruthy()
      expect(await q('SELECT 1 FROM invoice_files WHERE invoice_id = $1', [issued.invoice.id])).toHaveLength(0)

      // Money and order numbers stay.
      expect(await one('SELECT order_number, total_amount::float AS total FROM orders WHERE id = $1', [mine.id]))
        .toEqual({ order_number: mine.order_number, total: 160 })
      expect(await one('SELECT amount::float AS amount, order_draft_id FROM payments WHERE user_id = $1', [user.id]))
        .toEqual({ amount: 160, order_draft_id: draft })
      expect((await one('SELECT total_paise FROM invoices WHERE id = $1', [issued.invoice.id])).total_paise).toBe(issued.invoice.totalPaise)
      // The bill can still be drawn, without the person.
      const redrawn = await invoices.getPdfForAdmin(mine.id)
      expect(redrawn.buffer.length).toBeGreaterThan(500)

      // Kept by law, unreadable in the database.
      const kept = await q('SELECT record_type, payload_enc, retain_until FROM retained_records WHERE user_ref = $1', [user.id])
      expect(kept.map((k) => k.record_type)).toEqual(expect.arrayContaining(['ACCOUNT', 'ORDER', 'INVOICE']))
      for (const k of kept) {
        expect(k.payload_enc.startsWith('v1:')).toBe(true)
        expect(k.payload_enc).not.toContain(phone)
        expect(k.retain_until.getTime()).toBeGreaterThan(Date.now() + 360 * 86400000)
      }
      // Delivery details one year; the invoice eight years after its financial year closes.
      expect((await q(`SELECT 1 FROM retained_records WHERE user_ref = $1 AND record_type <> 'INVOICE'
                         AND retain_until > NOW() + INTERVAL '13 months'`, [user.id]))).toHaveLength(0)
      const { afterFinancialYear } = await import('../../src/modules/admin/account-deletion/account-deletion.erase.js')
      const { invoice_date: invoiceDate } = await one('SELECT invoice_date FROM invoices WHERE id = $1', [issued.invoice.id])
      expect(kept.find((k) => k.record_type === 'INVOICE').retain_until).toEqual(afterFinancialYear(invoiceDate, 8))

      const { decryptSecret } = await import('../../src/utils/secret-box.js')
      const orderCopy = kept.find((k) => k.record_type === 'ORDER')
      expect(decryptSecret(orderCopy.payload_enc)).toContain(phone)

      // Nobody else changed.
      expect((await one('SELECT name, phone FROM users WHERE id = $1', [neighbour.id])))
        .toEqual({ name: `Neighbour ${tag}`, phone: neighbour.phone })
      expect((await one('SELECT address_line1 FROM addresses WHERE user_id = $1', [neighbour.id])).address_line1).toBe(neighbourLine)
      expect((await one('SELECT delivery_address FROM orders WHERE id = $1', [neighbourOrder.id])).delivery_address)
        .toEqual({ address_line1: neighbourLine })

      // The same number can sign up again as a new person.
      const again = await call('POST', '/auth/verify-otp', { body: { phone, otp: '123456', challenge_id: await sendOtp(phone) } })
      expect(again.json().data.user.id).not.toBe(user.id)
    }, 120000)

    it("leaves another person's rows byte for byte, even when their text looks alike", async () => {
      const tag = uid().slice(0, 8)
      const landmark = `Near Metro Station ${tag}`
      const email = `ram-${tag}@example.test`
      const otherEmail = `shri${email}`
      const user = await seedUser(pool, { name: `Ram Sevak ${tag}` })
      const neighbour = await seedUser(pool, { name: `Ram Sevak ${tag}` })
      await q('UPDATE users SET email = $2 WHERE id = $1', [user.id, email])
      for (const id of [user.id, neighbour.id]) {
        await q(`INSERT INTO addresses (user_id, address_line1, landmark, city, pincode) VALUES ($1, $2, $3, 'Kolkata', '700001')`,
          [id, `Flat of ${id}`, landmark])
      }
      const longer = `9${user.phone}`
      const text = `${neighbour.name} at ${landmark}, ${otherEmail}, ref ${longer}`
      await q('INSERT INTO notifications (user_id, title, body, data) VALUES ($1, $2, $3, $4)',
        [neighbour.id, landmark, text, JSON.stringify({ note: text })])
      await q(`INSERT INTO audit_logs (actor_user_id, target_type, target_id, action, after) VALUES ($1, 'user', $1, 'profile_updated', $2)`,
        [neighbour.id, JSON.stringify({ customerId: 'x', note: text, amount: Number(longer) })])
      const wallet = await one('INSERT INTO wallets (user_id, balance) VALUES ($1, 5) RETURNING id', [neighbour.id])
      await q(`INSERT INTO wallet_transactions (wallet_id, type, amount, description) VALUES ($1, 'CREDIT', 5, $2)`, [wallet.id, text])

      const theirs = async () => ({
        notifications: await q('SELECT title, body, data::text AS data FROM notifications WHERE user_id = $1', [neighbour.id]),
        audit: await q(`SELECT after::text AS after FROM audit_logs WHERE actor_user_id = $1 AND action = 'profile_updated'`, [neighbour.id]),
        wallet: await q('SELECT description, amount::text AS amount FROM wallet_transactions WHERE wallet_id = $1', [wallet.id]),
      })
      const before = await theirs()

      expect((await deleteMe(user)).statusCode).toBe(201)
      await makeDue(user.id)
      expect(await worker.processDueAccountDeletions()).toBe(1)
      expect(await theirs()).toEqual(before)
    }, 60000)

    it('lets password staff (role ADMIN on a shop roster) delete their own account', async () => {
      const staff = await seedUser(pool, { role: 'ADMIN', name: 'Counter Staff' })
      await own((await shop()).id, staff.id, 'VENDOR_STAFF')
      expect((await call('DELETE', '/auth/account', { token: tokenFor(staff) })).statusCode).toBe(200)
    })

    it('gives each signed-in person their own limit on a shared address', async () => {
      const send = async (user) => (await app.inject({
        method: 'PUT', url: '/api/v1/privacy/nominee', remoteAddress: '10.200.1.1',
        headers: { authorization: `Bearer ${tokenFor(user)}` },
        payload: { name: 'Asha', phone: '9876543210', relation: 'sister' },
      })).statusCode
      const first = await seedUser(pool)
      const second = await seedUser(pool)
      const codes = []
      for (let i = 0; i < 21; i++) codes.push(await send(first))
      expect(codes.at(-1)).toBe(429)
      expect(await send(second)).toBe(200)
    })

    it('erases a captain and a laundry owner, including papers, bank details and the shop contact', async () => {
      const tag = uid().slice(0, 8)
      const captain = await seedUser(pool, { role: 'RIDER', name: `Captain Ferncastle ${tag}` })
      const vendor = await shop()
      const owner = await seedUser(pool, { name: `Owner Larkspur ${tag}` })
      await own(vendor.id, owner.id)
      await own(vendor.id, captain.id, 'VENDOR_RIDER')
      await q(`INSERT INTO rider_profiles (user_id, vehicle_number, aadhar_url, bank_account_number) VALUES ($1, $2, $3, '123456789012')`,
        [captain.id, `WB-${tag}`, `private://documents/a-${tag}.jpg`])
      await q(`INSERT INTO rider_documents (rider_id, doc_type, doc_url) VALUES ($1, 'aadhaar', $2)`,
        [captain.id, `private://documents/b-${tag}.jpg`])
      await q('UPDATE vendors SET owner_name = $2, phone = $3, bank_account_number = $4, pan_number = $5 WHERE id = $1',
        [vendor.id, `Owner Larkspur ${tag}`, owner.phone, '998877665544', 'ABCDE1234F'])
      await q(`INSERT INTO vendor_documents (vendor_id, document_type, file_url) VALUES ($1, 'pan_card', $2)`,
        [vendor.id, `private://documents/c-${tag}.pdf`])

      const shopPhone = newPhone()
      await q('UPDATE vendors SET phone = $2 WHERE id = $1', [vendor.id, shopPhone])
      const customer = await seedUser(pool)
      const carried = await order(customer.id, vendor.id, 'DELIVERED', { riderId: captain.id })
      await q('INSERT INTO notifications (user_id, title, body, data) VALUES ($1, $2, $3, $4)',
        [customer.id, 'On the way', `Captain Ferncastle ${tag} is coming`, JSON.stringify({ orderId: carried.id })])
      await q(`INSERT INTO order_events (order_id, new_status, note) VALUES ($1, 'DELIVERED', $2)`,
        [carried.id, `Captain Ferncastle ${tag} ${captain.phone}`])
      await q(`INSERT INTO audit_logs (actor_user_id, target_type, target_id, action, after) VALUES ($1, 'vendor', $2, 'vendor_updated', $3)`,
        [owner.id, vendor.id, JSON.stringify({ name: vendor.name, owner_name: `Owner Larkspur ${tag}`, pan_number: 'ABCDE1234F', phone: shopPhone })])
      await q(`INSERT INTO admin_activity_log (admin_id, action, entity_type, entity_id, new_value) VALUES ($1, 'edit', 'vendor', $2, $3)`,
        [customer.id, vendor.id, JSON.stringify({ bank_account_number: '998877665544', note: `call ${shopPhone}` })])

      await q(`INSERT INTO shop_financials (vendor_id, period_type, period_start, period_end, gross_revenue, net_revenue, total_orders,
           avg_order_value, platform_commission, delivery_costs, refund_amount, payout_amount, payout_status, paid_at, attempt_count)
         VALUES ($1, 'DAILY', '2026-05-01', '2026-05-01', 100, 90, 1, 100, 10, 0, 0, 90, 'PAID', '2026-05-02T10:00:00Z', 1)`, [vendor.id])
      await q(`INSERT INTO rider_payouts (rider_id, amount, period_start, period_end, status, paid_at)
         VALUES ($1, 500, '2026-02-01', '2026-02-07', 'PAID', '2026-02-10T10:00:00Z')`, [captain.id])

      // The captain cannot leave the shop blocked by the owner's history, and vice versa.
      for (const user of [captain, owner]) {
        expect((await deleteMe(user)).statusCode).toBe(201)
        await makeDue(user.id)
        expect(await worker.processDueAccountDeletions()).toBe(1)
      }
      for (const needle of [captain.phone, owner.phone, shopPhone, `Captain Ferncastle ${tag}`, `Owner Larkspur ${tag}`, `WB-${tag}`,
        `-${tag}.jpg`, `-${tag}.pdf`, '998877665544', 'ABCDE1234F']) {
        expect(await findEverywhere(needle)).toEqual([])
      }
      // Payout books: 8 years after 31 March closing the year of the last payout.
      const until = async (user, type) => (await one(
        'SELECT retain_until FROM retained_records WHERE user_ref = $1 AND record_type = $2', [user.id, type]))?.retain_until.toISOString()
      expect(await until(owner, 'PARTNER')).toBe('2035-03-31T18:30:00.000Z')
      expect(await until(captain, 'CAPTAIN_PAYOUT')).toBe('2034-03-31T18:30:00.000Z')
      const history = await one(`SELECT after FROM audit_logs WHERE target_id = $1 AND action = 'vendor_updated'`, [vendor.id])
      expect(history.after.name).toBe(vendor.name)
      const v = await one('SELECT name, bank_account_number, pan_number, is_active FROM vendors WHERE id = $1', [vendor.id])
      expect(v).toMatchObject({ name: vendor.name, bank_account_number: null, pan_number: null, is_active: false })
      expect(await q('SELECT 1 FROM vendor_employees WHERE user_id = ANY($1::uuid[]) AND is_active', [[captain.id, owner.id]])).toHaveLength(0)
    }, 120000)

    it('waits, erasing nothing, when no encryption key is configured in production', async () => {
      const user = await seedUser(pool, { name: 'Keyless Person' })
      await deleteMe(user)
      await makeDue(user.id)
      const saved = { mode: env.NODE_ENV, key: env.SETTINGS_ENCRYPTION_KEY }
      Object.assign(env, { NODE_ENV: 'production', SETTINGS_ENCRYPTION_KEY: undefined })
      try {
        expect(await worker.processDueAccountDeletions()).toBe(0)
      } finally {
        Object.assign(env, { NODE_ENV: saved.mode, SETTINGS_ENCRYPTION_KEY: saved.key })
      }
      expect(await one('SELECT name, anonymized_at FROM users WHERE id = $1', [user.id]))
        .toEqual({ name: 'Keyless Person', anonymized_at: null })
      expect(await worker.processDueAccountDeletions()).toBe(1)
    })
  })
})
