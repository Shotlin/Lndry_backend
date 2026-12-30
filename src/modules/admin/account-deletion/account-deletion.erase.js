/**
 * Erases every personal value of one user, inside the caller's transaction.
 *
 * Rows that money, tax or other people depend on stay (ids, order numbers,
 * amounts); what identifies the person is removed. What the law makes us keep
 * is first copied into `retained_records`, encrypted.
 */
import { encryptSecret } from '../../../utils/secret-box.js'
import { decryptRow } from '../../../utils/field-crypto.js'
import { findSoleOwnedVendorIds } from './account-deletion.blockers.js'

// How long each kind of retained record is kept.
/** Account identity, for the logs that must be kept a year (DPDP Rules, rule 8). */
export const RETAIN_ACCOUNT_YEARS = 1
/** Order delivery details, after the latest processing (rule 8). */
export const RETAIN_ORDER_YEARS = 1
/** Invoice identity: tax records, this long after the end of the invoice's financial year. */
export const RETAIN_INVOICE_YEARS_AFTER_FY = 8
/** PAN and bank behind payouts: books of account, this long after the last payout's financial year. */
export const RETAIN_PAYOUT_YEARS_AFTER_FY = 8
/** Partner details that never had a payout: no books depend on them. */
export const RETAIN_PARTNER_YEARS = 1

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000

/** Midnight (India) that closes 31 March, `years` after the Indian financial year containing `date`. */
export function afterFinancialYear(date, years) {
  const ist = new Date(new Date(date).getTime() + IST_OFFSET_MS)
  const yearEnding = ist.getUTCFullYear() + (ist.getUTCMonth() >= 3 ? 1 : 0)
  return new Date(Date.UTC(yearEnding + years, 3, 1) - IST_OFFSET_MS)
}

const yearsFromNow = (years) => {
  const d = new Date()
  d.setUTCFullYear(d.getUTCFullYear() + years)
  return d
}

const PERSONAL_KEYS = /^(name|full_?name|customer_?name|owner_?name|contact_?name|phone|phone_?number|customer_?phone|mobile|contact|email|vpa|address|address_?line_?[12]|landmark|city|state|pincode|lat|lng|latitude|longitude|pan|pan_?number|bank_?account_?number|bank_?ifsc|bank_?holder_?name|birthday|avatar_?url|photo_?url|ip|ip_?address|notes)$/i

/** Same shape, nothing left in it: apps reading these keys still find them. */
function blank(value) {
  if (typeof value === 'string') return ''
  if (typeof value === 'number') return null
  if (Array.isArray(value)) return value.map(blank)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, blank(v)]))
  }
  return value
}

const OWNER_KEYS = /^(owner_?name|phone|phone_?number|mobile|contact|email|pan|pan_?number|bank_?account_?number|bank_?ifsc|bank_?name|bank_?holder_?name)$/i

/** Blank the values of personal keys wherever they sit in a JSON document. */
export function scrubKeys(value, keys = PERSONAL_KEYS) {
  if (Array.isArray(value)) return value.map((v) => scrubKeys(v, keys))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, keys.test(k) ? blank(v) : scrubKeys(v, keys)])
  )
}
const scrubOwnerKeys = (value) => scrubKeys(value, OWNER_KEYS)

// Text that can quote a person's details: history, messages and logs. Each is
// only touched in rows tied to this person; `$1` = the user, `$2` = their ids,
// `$3` = their ids and order numbers as text.
const mentions = (expr) => `EXISTS (SELECT 1 FROM unnest($3::text[]) ref WHERE strpos(${expr}, ref) > 0)`
const LINKED_ROWS = [
  ['notifications', ['title', 'body', 'data'], `user_id = $1 OR ${mentions("coalesce(data::text, '') || coalesce(body, '')")}`],
  ['audit_logs', ['before', 'after'], 'actor_user_id = $1 OR target_id = ANY($2::uuid[])'],
  ['admin_activity_log', ['old_value', 'new_value'], 'admin_id = $1 OR entity_id = ANY($2::uuid[])'],
  ['shop_transactions', ['description', 'metadata'],
    'rider_id = $1 OR created_by = $1 OR order_id = ANY($2::uuid[]) OR reference_id = ANY($2::uuid[])'],
  ['wallet_transactions', ['description'], 'wallet_id IN (SELECT id FROM wallets WHERE user_id = $1)'],
  ['stock_movements', ['metadata'], 'actor_user_id = $1 OR order_id = ANY($2::uuid[])'],
  ['vendor_import_jobs', ['errors'], 'actor_user_id = $1'],
  ['order_events', ['note'], 'order_id = ANY($2::uuid[])'],
  ['order_status_history', ['note'], 'order_id = ANY($2::uuid[])'],
  ['store_order_status_events', ['note'], 'store_order_id = ANY($2::uuid[])'],
]
// The phone number belongs to this person alone, so it is removed wherever free text may quote it.
const PHONE_COLUMNS = [
  ...LINKED_ROWS.map(([table, columns]) => [table, columns]),
  ['notification_events', ['title', 'body', 'error_summary']], ['order_recovery_events', ['metadata']],
  ['orders', ['delivery_address', 'delivery_notes', 'delivery_instructions', 'cancelled_reason']],
  ['store_orders', ['notes', 'delivery_address']], ['order_drafts', ['snapshot']], ['payments', ['metadata']],
  ['vendor_support_tickets', ['title', 'description', 'admin_reply', 'vendor_reply', 'admin_notes']],
  ['vendor_customer_ledger', ['reason']], ['vendor_return_cases', ['note', 'reason']], ['reviews', ['comment']],
  ['account_deletion_requests', ['reason', 'review_note']],
]

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The number on its own, not as part of a longer one. */
const phonePattern = (phone) => new RegExp(`(?<![0-9])((?:91)?)${phone}(?![0-9])`, 'g')

/** An address of the same spelling inside a longer one (shriram@… for ram@…) is someone else's. */
const emailPattern = (email) => new RegExp(`(?<![A-Za-z0-9._%+-])${escapeRegex(email)}(?![A-Za-z0-9-]|\\.[A-Za-z0-9])`, 'gi')

/** Applies `text` to every string value of a document; keys and other types stay. */
function mapValues(value, text, number) {
  if (typeof value === 'string') return text(value)
  if (typeof value === 'number') return number(value)
  if (Array.isArray(value)) return value.map((v) => mapValues(v, text, number))
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapValues(v, text, number)]))
  }
  return value
}

/** Rewrites the columns of the rows matched by `where` through `change`. Table and column names are constants. */
async function rewrite(client, types, table, columns, where, params, change) {
  for (const column of columns) {
    const type = types.get(`${table}.${column}`)
    if (!type) continue
    const json = type === 'json' || type === 'jsonb'
    const found = await rows(client, `SELECT id, ${column} AS v FROM ${table} WHERE ${column} IS NOT NULL AND (${where})`, params)
    for (const row of found) {
      const next = change(row.v)
      const [before, after] = [row.v, next].map((v) => (json ? JSON.stringify(v) : v))
      if (before !== after) await client.query(`UPDATE ${table} SET ${column} = $2 WHERE id = $1`, [row.id, after])
    }
  }
}

async function removePhone(client, types, phone) {
  const pattern = phonePattern(phone)
  const change = (value) => mapValues(value,
    (s) => s.replace(pattern, '$10000000000'),
    (n) => (String(n) === phone || String(n) === `91${phone}` ? 0 : n))
  for (const [table, columns] of PHONE_COLUMNS) {
    for (const column of columns) {
      await rewrite(client, types, table, [column], `strpos(${column}::text, $1) > 0`, [phone], change)
    }
  }
}

async function columnTypes(client) {
  const { rows: found } = await client.query(
    `SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'`
  )
  return new Map(found.map((r) => [`${r.table_name}.${r.column_name}`, r.data_type]))
}

const rows = async (client, sql, params) => (await client.query(sql, params)).rows
const parseJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v)

function addressLines(value) {
  if (!value) return []
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === 'object') return addressLines(parsed)
    } catch { /* a plain written address */ }
    return [value]
  }
  return ['address_line1', 'address_line2', 'addressLine1', 'addressLine2', 'landmark', 'address', 'full_address']
    .map((k) => value[k])
    .filter((v) => typeof v === 'string')
}

/** Encrypted copy of what must be kept. Throws (and so rolls everything back) when no key is configured. */
async function retain(client, userId, type, sourceId, payload, until) {
  await client.query(
    `INSERT INTO retained_records (user_ref, record_type, source_id, payload_enc, retain_until)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, type, sourceId, encryptSecret(JSON.stringify(payload)), until]
  )
}

/**
 * @returns {Promise<{files: string[]}>} stored files to remove once the transaction has committed
 */
export async function eraseUserData(client, userId) {
  const types = await columnTypes(client)
  const [user] = await rows(client, 'SELECT * FROM users WHERE id = $1', [userId])
  const vendorIds = await findSoleOwnedVendorIds(client, userId)
  const files = []
  const addFiles = (...urls) => files.push(...urls.flat().filter((u) => typeof u === 'string' && u))

  const digits = `${user.phone || ''}`.replace(/\D/g, '')
  // Placeholder logins ('del_…', 's:…') are not phone numbers.
  const phone = digits.length >= 10 && !/^(del_|s:)/.test(user.phone) ? digits.slice(-10) : null
  const emails = new Set([user.email].filter(Boolean))
  const names = new Set()
  const shopPhones = new Set()
  const addName = (n) => { if (n && n.trim().length >= 3 && n !== 'Deleted User') names.add(n.trim()) }
  addName(user.name)

  // ── read everything that is about to go ────────────────────────────────
  const addresses = await rows(client, 'SELECT * FROM addresses WHERE user_id = $1', [userId])
  const orders = await rows(client, 'SELECT * FROM orders WHERE user_id = $1', [userId])
  const storeOrders = await rows(client, 'SELECT * FROM store_orders WHERE customer_user_id = $1', [userId])
  const bulkOrders = await rows(client, 'SELECT id, order_number, delivery_address, created_at FROM bulk_orders WHERE user_id = $1', [userId])
  const scheduled = await rows(client, 'SELECT id, delivery_address, scheduled_for FROM scheduled_orders WHERE user_id = $1', [userId])
  const vcAddresses = await rows(client, 'SELECT * FROM vendor_customer_addresses WHERE customer_user_id = $1', [userId])
  const invoices = await rows(client, 'SELECT id, invoice_number, order_id, snapshot, invoice_date FROM invoices WHERE customer_id = $1', [userId])
  const orderIds = orders.map((o) => o.id)
  const storeOrderIds = storeOrders.map((o) => o.id)

  const addressTexts = new Set(
    [...addresses, ...vcAddresses, ...orders.map((o) => o.delivery_address), ...storeOrders.map((o) => o.delivery_address),
      ...bulkOrders.map((o) => o.delivery_address), ...scheduled.map((o) => o.delivery_address)]
      .flatMap(addressLines)
      .map((s) => s.trim())
      .filter((s) => s.length >= 8)
  )

  // ── the locked archive ─────────────────────────────────────────────────
  const identity = { name: user.name, phone: user.phone, email: user.email }
  await retain(client, userId, 'ACCOUNT', userId, { ...identity, role: user.role, created_at: user.created_at },
    yearsFromNow(RETAIN_ACCOUNT_YEARS))
  for (const o of orders) {
    await retain(client, userId, 'ORDER', o.id, {
      ...identity, order_number: o.order_number, delivery_address: o.delivery_address,
      delivery_notes: o.delivery_notes, created_at: o.created_at, delivered_at: o.delivered_at,
    }, yearsFromNow(RETAIN_ORDER_YEARS))
  }
  for (const o of [...storeOrders, ...bulkOrders]) {
    await retain(client, userId, 'ORDER', o.id, {
      ...identity, order_number: o.order_number, delivery_address: o.delivery_address, created_at: o.created_at,
    }, yearsFromNow(RETAIN_ORDER_YEARS))
  }
  for (const inv of invoices) {
    await retain(client, userId, 'INVOICE', inv.id, {
      invoice_number: inv.invoice_number, invoice_date: inv.invoice_date, customer: parseJson(inv.snapshot)?.customer ?? identity,
    }, afterFinancialYear(inv.invoice_date, RETAIN_INVOICE_YEARS_AFTER_FY))
  }

  // ── account ────────────────────────────────────────────────────────────
  addFiles(/avatars?\//.test(user.avatar_url || '') ? user.avatar_url : null)
  await client.query(
    `UPDATE users
        SET phone = 'del_' || substr(replace(id::text, '-', ''), 1, 11),
            email = NULL, name = 'Deleted User', avatar_url = NULL, birthday = NULL, fcm_token = NULL,
            referral_code = NULL, last_location = NULL, location_updated_at = NULL, password_hash = NULL,
            totp_secret = NULL, totp_recovery_codes = NULL, totp_enabled = false, block_reason = NULL,
            is_active = false, anonymized_at = NOW(),
            session_version = COALESCE(session_version, 1) + 1, updated_at = NOW()
      WHERE id = $1`,
    [userId]
  )
  for (const table of ['fcm_tokens', 'devices', 'notifications', 'wishlist', 'privacy_nominees', 'customer_segment_members',
    'coupon_target_users', 'user_shop_allocations']) {
    await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId])
  }
  await client.query(`UPDATE user_consents SET ip = NULL, user_agent = NULL WHERE user_id = $1`, [userId])
  await client.query(`UPDATE privacy_requests SET message = 'Deleted', response = NULL, updated_at = NOW() WHERE user_id = $1`, [userId])
  if (phone) {
    await client.query(`DELETE FROM otp_challenges WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1`, [phone])
  }

  // ── drafts and addresses (a draft a payment points to is emptied, not removed) ──
  const drafts = await rows(client,
    `SELECT d.id, d.snapshot, EXISTS (SELECT 1 FROM payments p WHERE p.order_draft_id = d.id) AS paid
       FROM order_drafts d WHERE d.user_id = $1`, [userId])
  if (drafts.length) {
    await client.query(`UPDATE order_recovery_events SET metadata = NULL WHERE order_draft_id = ANY($1::uuid[])`, [drafts.map((d) => d.id)])
  }
  for (const d of drafts) {
    if (!d.paid) {
      await client.query('DELETE FROM order_drafts WHERE id = $1', [d.id])
      continue
    }
    const snapshot = parseJson(d.snapshot) || {}
    if (snapshot.address) snapshot.address = blank(snapshot.address)
    await client.query('UPDATE order_drafts SET snapshot = $2 WHERE id = $1', [d.id, JSON.stringify(snapshot)])
  }
  await client.query(
    `DELETE FROM addresses a WHERE a.user_id = $1 AND NOT EXISTS (SELECT 1 FROM order_drafts d WHERE d.address_id = a.id)`,
    [userId]
  )
  await client.query(
    `UPDATE addresses SET label = NULL, address_line1 = 'Deleted', address_line2 = NULL, landmark = NULL,
            city = 'Deleted', state = NULL, pincode = '000000', lat = NULL, lng = NULL, updated_at = NOW()
      WHERE user_id = $1`,
    [userId]
  )

  // ── orders ─────────────────────────────────────────────────────────────
  if (orders.length) {
    await client.query('UPDATE order_lines SET note = NULL WHERE order_id = ANY($1::uuid[])', [orderIds])
  }
  for (const [table, list] of [['orders', orders], ['bulk_orders', bulkOrders], ['scheduled_orders', scheduled]]) {
    for (const o of list) {
      await client.query(`UPDATE ${table} SET delivery_address = $2 WHERE id = $1`,
        [o.id, JSON.stringify(blank(parseJson(o.delivery_address) ?? {}))])
    }
  }
  await client.query(`UPDATE scheduled_orders SET status = 'CANCELLED' WHERE user_id = $1 AND status IN ('SCHEDULED','PROCESSING')`, [userId])

  if (orderIds.length) {
    addFiles(orders.map((o) => o.proof_photo_url))
    addFiles((await rows(client, 'DELETE FROM order_pickup_photos WHERE order_id = ANY($1::uuid[]) RETURNING photo_url', [orderIds])).map((r) => r.photo_url))
    addFiles((await rows(client,
      `SELECT unnest(p.photo_urls) AS url FROM order_reconciliation_problems p
         JOIN order_reconciliations r ON r.id = p.order_reconciliation_id WHERE r.order_id = ANY($1::uuid[])`, [orderIds])).map((r) => r.url))
    await client.query(
      `UPDATE order_reconciliation_problems SET photo_urls = '{}', custom_message = NULL
        WHERE order_reconciliation_id IN (SELECT id FROM order_reconciliations WHERE order_id = ANY($1::uuid[]))`, [orderIds])
    await client.query(`UPDATE order_reconciliations SET reason = NULL WHERE order_id = ANY($1::uuid[])`, [orderIds])
    addFiles((await rows(client, 'SELECT proof_photo_url FROM order_assignments WHERE order_id = ANY($1::uuid[])', [orderIds])).map((r) => r.proof_photo_url))
    await client.query(
      `UPDATE order_assignments SET proof_photo_url = NULL, rating_note = NULL, delivery_lat = NULL,
              delivery_lng = NULL, pickup_lat = NULL, pickup_lng = NULL
        WHERE order_id = ANY($1::uuid[])`, [orderIds])
    await client.query(`UPDATE order_events SET note = NULL WHERE order_id = ANY($1::uuid[])`, [orderIds])
    await client.query(`UPDATE order_status_history SET note = NULL WHERE order_id = ANY($1::uuid[])`, [orderIds])
    await client.query(
      `UPDATE orders SET delivery_notes = NULL, delivery_instructions = NULL, proof_photo_url = NULL,
              cancelled_reason = CASE WHEN cancelled_reason IS NULL THEN NULL ELSE 'Cancelled' END,
              weight_adjustment_reason = NULL, count_adjustment_reason = NULL
        WHERE user_id = $1`, [userId])
    await client.query(
      `UPDATE notification_events SET title = NULL, body = NULL, error_summary = NULL WHERE order_id = ANY($1::uuid[])`, [orderIds])
  }
  await client.query(`UPDATE notification_events SET title = NULL, body = NULL, error_summary = NULL WHERE recipient_user_id = $1`, [userId])

  addFiles(storeOrders.map((o) => o.photo_path))
  await client.query(
    `UPDATE store_orders SET delivery_address = NULL, notes = NULL, photo_path = NULL, cancel_reason = NULL
      WHERE customer_user_id = $1`, [userId])
  if (storeOrderIds.length) {
    await client.query(`UPDATE store_order_status_events SET note = NULL WHERE store_order_id = ANY($1::uuid[])`, [storeOrderIds])
  }

  // ── reviews, tickets, the laundries' customer records ───────────────────
  await client.query(`UPDATE reviews SET comment = NULL WHERE user_id = $1`, [userId])
  await client.query(
    `UPDATE vendor_support_tickets SET title = 'Deleted', description = 'Deleted', admin_notes = NULL,
            admin_reply = NULL, vendor_reply = NULL
      WHERE user_id = $1`, [userId])
  await client.query(`DELETE FROM vendor_customer_profiles WHERE customer_user_id = $1`, [userId])
  await client.query(`DELETE FROM vendor_customer_addresses WHERE customer_user_id = $1`, [userId])
  await client.query(
    `UPDATE vendor_customer_ledger SET customer_name = 'Deleted customer', customer_phone = NULL, reason = NULL
      WHERE customer_user_id = $1
         OR ($2::text IS NOT NULL AND right(regexp_replace(coalesce(customer_phone, ''), '[^0-9]', '', 'g'), 10) = $2)`,
    [userId, phone])
  await client.query(`UPDATE vendor_return_cases SET note = NULL, decision_note = NULL, reason = 'Deleted' WHERE customer_user_id = $1`, [userId])
  await client.query(`UPDATE vendor_customer_corrections SET summary = 'Deleted', customer_message = 'Deleted' WHERE customer_user_id = $1`, [userId])
  await client.query(
    `UPDATE vendor_order_holds SET payload = '{}'::jsonb
      WHERE strpos(payload::text, $1) > 0 OR ($2::text IS NOT NULL AND strpos(payload::text, $2) > 0)`,
    [userId, phone])

  for (const p of await rows(client, 'SELECT id, metadata FROM payments WHERE user_id = $1 AND metadata IS NOT NULL', [userId])) {
    await client.query('UPDATE payments SET metadata = $2 WHERE id = $1', [p.id, JSON.stringify(scrubKeys(p.metadata))])
  }

  // ── invoices: number and amounts stay, the person goes, the PDF is redrawn on demand ──
  for (const inv of invoices) {
    const snapshot = parseJson(inv.snapshot) || {}
    snapshot.customer = { id: userId, name: 'Deleted customer', phone: null, email: null, address: '' }
    await client.query('UPDATE invoices SET snapshot = $2, updated_at = NOW() WHERE id = $1', [inv.id, JSON.stringify(snapshot)])
    await client.query('DELETE FROM invoice_files WHERE invoice_id = $1', [inv.id])
  }

  // ── captain ────────────────────────────────────────────────────────────
  const riderIds = []
  for (const p of await rows(client, 'SELECT id, license_url, aadhar_url FROM rider_profiles WHERE user_id = $1', [userId])) {
    riderIds.push(p.id)
    addFiles(p.license_url, p.aadhar_url)
  }
  // A captain who was paid out: who was paid, and into which account, is part of the books.
  const [paid] = await rows(client, 'SELECT MAX(COALESCE(paid_at, period_end)) AS at FROM rider_payouts WHERE rider_id = $1', [userId])
  if (paid.at) {
    const [bank] = await rows(client, 'SELECT bank_account_number, bank_ifsc, bank_name FROM rider_profiles WHERE user_id = $1', [userId])
    await retain(client, userId, 'CAPTAIN_PAYOUT', userId, { ...identity, ...decryptRow(bank ?? {}) },
      afterFinancialYear(paid.at, RETAIN_PAYOUT_YEARS_AFTER_FY))
  }
  await client.query(
    `UPDATE rider_profiles SET vehicle_number = NULL, license_url = NULL, aadhar_url = NULL, bank_account_number = NULL,
            bank_ifsc = NULL, bank_name = NULL, current_lat = NULL, current_lng = NULL,
            is_online = false, is_approved = false, updated_at = NOW()
      WHERE user_id = $1`, [userId])
  addFiles((await rows(client, 'DELETE FROM rider_documents WHERE rider_id = $1 RETURNING doc_url', [userId])).map((r) => r.doc_url))
  await client.query(`UPDATE rider_earnings SET description = NULL WHERE rider_id = $1`, [userId])

  // ── partner: application, their own laundry, website lead ──────────────
  const applications = await rows(client, 'SELECT * FROM vendor_applications WHERE owner_id = $1', [userId])
  const vendors = vendorIds.length ? await rows(client, 'SELECT * FROM vendors WHERE id = ANY($1::uuid[])', [vendorIds]) : []
  for (const v of [...vendors, ...applications].map((row) => decryptRow(row))) {
    // Only a laundry has payouts; an application row is not part of the books.
    const lastPayout = vendorIds.includes(v.id) ? (await rows(client,
      `SELECT GREATEST(
         (SELECT MAX(COALESCE(paid_at, period_end)) FROM shop_financials WHERE vendor_id = $1 AND payout_amount > 0),
         (SELECT MAX(created_at) FROM shop_transactions WHERE vendor_id = $1)) AS at`, [v.id]))[0].at : null
    await retain(client, userId, 'PARTNER', v.id, {
      business: v.name, owner_name: v.owner_name, phone: v.phone, email: v.email, gst_number: v.gst_number,
      pan_number: v.pan_number, bank_account_number: v.bank_account_number, bank_ifsc: v.bank_ifsc,
      bank_holder_name: v.bank_holder_name,
    }, lastPayout ? afterFinancialYear(lastPayout, RETAIN_PAYOUT_YEARS_AFTER_FY) : yearsFromNow(RETAIN_PARTNER_YEARS))
    if (v.email) emails.add(v.email)
    addName(v.owner_name)
    const shopDigits = `${v.phone || ''}`.replace(/\D/g, '').slice(-10)
    if (shopDigits.length === 10 && shopDigits !== phone) shopPhones.add(shopDigits)
    addFiles(v.logo_url, v.banner_url)
  }
  const applicationIds = applications.map((a) => a.id)
  const documents = await rows(client,
    'DELETE FROM vendor_documents WHERE vendor_application_id = ANY($1::uuid[]) OR vendor_id = ANY($2::uuid[]) RETURNING id, file_url',
    [applicationIds, vendorIds])
  const documentIds = documents.map((d) => d.id)
  addFiles(documents.map((d) => d.file_url))
  await client.query(
    `UPDATE vendor_applications SET email = NULL, phone = NULL, owner_name = NULL, bank_account_number = NULL,
            bank_ifsc = NULL, bank_name = NULL, bank_holder_name = NULL, pan_number = NULL, address_line1 = NULL,
            address_line2 = NULL, lat = NULL, lng = NULL, rejection_reason = NULL, updated_at = NOW()
      WHERE owner_id = $1`, [userId])
  if (vendorIds.length) {
    // Business name, address and GSTIN stay: other customers' invoices need them.
    await client.query(
      `UPDATE vendors SET owner_name = NULL, phone = NULL, email = NULL, bank_account_number = NULL, bank_ifsc = NULL,
              bank_name = NULL, bank_holder_name = NULL, pan_number = NULL, pos_onboarding_data = '{}'::jsonb,
              marketplace_published = false, is_open = false, is_active = false, account_enabled = false, updated_at = NOW()
        WHERE id = ANY($1::uuid[])`, [vendorIds])
    const vendorInvoices = await rows(client, 'SELECT id, snapshot FROM invoices WHERE vendor_id = ANY($1::uuid[])', [vendorIds])
    for (const inv of vendorInvoices) {
      const snapshot = parseJson(inv.snapshot) || {}
      if (!snapshot.vendor?.phone && !snapshot.vendor?.email) continue
      snapshot.vendor = { ...snapshot.vendor, phone: null, email: null }
      await client.query('UPDATE invoices SET snapshot = $2, updated_at = NOW() WHERE id = $1', [inv.id, JSON.stringify(snapshot)])
      await client.query('DELETE FROM invoice_files WHERE invoice_id = $1', [inv.id])
    }
  }
  await client.query(
    `DELETE FROM partner_leads
      WHERE claimed_by_user_id = $1
         OR ($2::text IS NOT NULL AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $2)`,
    [userId, phone])
  const employeeIds = (await rows(client,
    `UPDATE vendor_employees SET is_active = false, deleted_at = COALESCE(deleted_at, NOW()), updated_at = NOW()
      WHERE user_id = $1 RETURNING id`, [userId])).map((r) => r.id)
  await client.query(`UPDATE vendor_import_jobs SET actor_name = 'Deleted' WHERE actor_user_id = $1`, [userId])

  // ── history and logs: the rows stay, the personal values go ─────────────
  // Orders the person carried as a captain: messages and notes there may name them.
  const carried = await rows(client,
    `SELECT id, order_number FROM orders WHERE rider_id = $1 OR delivery_partner_id = $1
     UNION SELECT o.id, o.order_number FROM order_assignments a JOIN orders o ON o.id = a.order_id
      WHERE a.rider_id = $1 OR a.employee_id = $1`, [userId])
  const personIds = [userId, ...addresses.map((a) => a.id), ...employeeIds, ...riderIds]
  const businessIds = [...vendorIds, ...applicationIds, ...documentIds]
  const ownIds = [...personIds, ...orderIds, ...storeOrderIds, ...businessIds]
  for (const [table, idColumn, actor, columns, extra] of [
    ['audit_logs', 'target_id', 'actor_user_id', ['before', 'after'], ', user_agent = NULL'],
    ['admin_activity_log', 'entity_id', 'admin_id', ['old_value', 'new_value'], ''],
  ]) {
    await rewrite(client, types, table, columns, `${idColumn} = ANY($1::uuid[])`, [[...personIds, ...orderIds, ...storeOrderIds]], scrubKeys)
    // A laundry's history keeps its business name and address; its owner and accounts go.
    await rewrite(client, types, table, columns, `${idColumn} = ANY($1::uuid[])`, [businessIds], scrubOwnerKeys)
    await client.query(`UPDATE ${table} SET ip_address = NULL${extra} WHERE ${actor} = $1 OR ${idColumn} = $1`, [userId])
  }

  const refs = [...ownIds, ...[...orders, ...storeOrders, ...carried].map((o) => o.order_number), ...carried.map((o) => o.id)]
    .filter(Boolean)
  const linkedIds = [...ownIds, ...carried.map((o) => o.id)]
  const replacements = [
    ...[...emails].map((e) => [emailPattern(e), '']),
    ...[...addressTexts].map((a) => [new RegExp(escapeRegex(a), 'g'), '']),
    ...[...names].map((n) => [new RegExp(escapeRegex(n), 'g'), 'Deleted']),
    ...[...shopPhones].map((p) => [phonePattern(p), '$10000000000']),
  ]
  if (replacements.length) {
    const change = (value) => mapValues(value,
      (s) => replacements.reduce((out, [pattern, to]) => out.replace(pattern, to), s),
      (n) => (shopPhones.has(String(n)) ? 0 : n))
    for (const [table, columns, where] of LINKED_ROWS) {
      // Only the parameters the condition names may be passed.
      const used = [...new Set(where.match(/\$\d/g))].sort()
      const values = { $1: userId, $2: linkedIds, $3: refs.map(String) }
      const renumbered = used.reduce((sql, name, i) => sql.replaceAll(name, `__${i + 1}`), where).replaceAll('__', '$')
      await rewrite(client, types, table, columns, renumbered, used.map((name) => values[name]), change)
    }
  }
  if (phone) await removePhone(client, types, phone)

  return { files: [...new Set(files)] }
}
