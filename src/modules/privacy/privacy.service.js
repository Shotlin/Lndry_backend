/** Consent history, rights requests, nominee and data export for the signed-in person. */
import crypto from 'node:crypto'
import { query, getClient } from '../../config/database.js'
import { redis } from '../../config/redis.js'
import { emit as emitAudit } from '../../utils/audit-log.js'
import { decryptField } from '../../utils/field-crypto.js'
import { maskSecret } from '../../utils/secret-box.js'
import { NOTICE_VERSION, COMPLAINT_DAYS } from './privacy.notice.js'

const EXPORTS_PER_DAY = 3

const all = async (sql, params) => (await query(sql, params)).rows
const one = async (sql, params) => (await all(sql, params))[0] ?? null

export function audit(action, actor, targetType, targetId, after = null) {
  emitAudit(action, {
    actor_user_id: actor.userId,
    actor_role: actor.role ?? null,
    target_type: targetType,
    target_id: targetId,
    before: null,
    after,
    ip_address: actor.ip ?? null,
    user_agent: actor.userAgent ?? null,
  })
}

export async function getConsents(userId) {
  const latest = await all(
    `SELECT DISTINCT ON (purpose) purpose, granted, notice_version AS version, at, adult_confirmed
       FROM user_consents WHERE user_id = $1 ORDER BY purpose, seq DESC`,
    [userId])
  const service = latest.find((c) => c.purpose === 'SERVICE')
  return {
    needs_notice: !(service?.granted && service.adult_confirmed && service.version === NOTICE_VERSION),
    notice_version: NOTICE_VERSION,
    consents: latest.map(({ purpose, granted, version, at }) => ({ purpose, granted, version, at })),
  }
}

/** Appends one history row per choice; nothing is ever overwritten. */
export async function saveConsents(userId, body, actor) {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    for (const choice of body.choices) {
      await client.query(
        `INSERT INTO user_consents (user_id, purpose, granted, notice_version, lang, audience, adult_confirmed, ip, user_agent)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [userId, choice.purpose, choice.granted, body.notice_version, body.lang, body.audience, body.adult_confirmed,
          actor.ip ?? null, actor.userAgent?.slice(0, 400) ?? null])
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
  audit('privacy_consent_recorded', actor, 'user', userId, {
    notice_version: body.notice_version,
    choices: body.choices.map((c) => ({ purpose: c.purpose, granted: c.granted })),
  })
  return getConsents(userId)
}

const REQUEST_COLUMNS = 'id, reference, type, status, message, created_at, due_at, response'

export async function createRequest(userId, { type, message }, actor) {
  const reference = `PR-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`
  const row = await one(
    `INSERT INTO privacy_requests (user_id, reference, type, message, due_at)
     VALUES ($1, $2, $3, $4, NOW() + make_interval(days => $5)) RETURNING ${REQUEST_COLUMNS}`,
    [userId, reference, type, message, COMPLAINT_DAYS])
  audit('privacy_request_created', actor, 'privacy_request', row.id, { type, reference })
  return row
}

export const listRequests = (userId) =>
  all(`SELECT ${REQUEST_COLUMNS} FROM privacy_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`, [userId])

export const getNominee = (userId) =>
  one('SELECT name, phone, relation FROM privacy_nominees WHERE user_id = $1', [userId])

export async function saveNominee(userId, { name, phone, relation }, actor) {
  const row = await one(
    `INSERT INTO privacy_nominees (user_id, name, phone, relation) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone,
            relation = EXCLUDED.relation, updated_at = NOW()
     RETURNING name, phone, relation`,
    [userId, name, phone, relation])
  audit('privacy_nominee_saved', actor, 'user', userId)
  return row
}

export async function deleteNominee(userId, actor) {
  await query('DELETE FROM privacy_nominees WHERE user_id = $1', [userId])
  audit('privacy_nominee_removed', actor, 'user', userId)
}

/** @returns {Promise<boolean>} false once today's allowance is used up */
export async function takeExportSlot(userId) {
  const [[, count]] = await redis.multi()
    .incr(`privacy:export:${userId}`)
    .expire(`privacy:export:${userId}`, 24 * 60 * 60, 'NX')
    .exec()
  return count <= EXPORTS_PER_DAY
}

const masked = (value) => maskSecret(decryptField(value))

function maskBank(row) {
  if (!row) return row
  const out = { ...row }
  for (const key of ['bank_account_number', 'pan_number']) if (key in out) out[key] = masked(out[key])
  for (const key of ['bank_ifsc', 'bank_holder_name']) if (key in out) out[key] = decryptField(out[key])
  return out
}

async function partnerData(userId) {
  const business = `name, owner_name, phone, email, address_line1, address_line2, city, state, pincode,
                    gst_number, pan_number, bank_account_number, bank_ifsc, bank_name, bank_holder_name, status, created_at`
  const [applications, businesses, rider, riderDocuments, employment, documents, earnings] = await Promise.all([
    all(`SELECT ${business} FROM vendor_applications WHERE owner_id = $1`, [userId]),
    all(`SELECT ${business} FROM vendors v WHERE v.id IN
           (SELECT vendor_id FROM vendor_employees WHERE user_id = $1 AND role = 'VENDOR_OWNER' AND deleted_at IS NULL)`, [userId]),
    one(`SELECT vehicle_type, vehicle_number, is_approved, total_deliveries, rating, bank_account_number, bank_ifsc,
                bank_name, created_at FROM rider_profiles WHERE user_id = $1`, [userId]),
    all('SELECT doc_type, verified, uploaded_at FROM rider_documents WHERE rider_id = $1', [userId]),
    all(`SELECT v.name AS business, e.role, e.is_active, e.created_at FROM vendor_employees e
           JOIN vendors v ON v.id = e.vendor_id WHERE e.user_id = $1`, [userId]),
    all(`SELECT document_type, status, created_at FROM vendor_documents
          WHERE vendor_application_id IN (SELECT id FROM vendor_applications WHERE owner_id = $1)
             OR vendor_id IN (SELECT vendor_id FROM vendor_employees WHERE user_id = $1 AND role = 'VENDOR_OWNER')`, [userId]),
    all('SELECT amount, type, created_at FROM rider_earnings WHERE rider_id = $1 ORDER BY created_at DESC LIMIT 5000', [userId]),
  ])
  if (!applications.length && !businesses.length && !rider && !employment.length) return undefined
  return {
    applications: applications.map(maskBank),
    businesses: businesses.map(maskBank),
    captain: rider ? maskBank(rider) : null,
    documents: [...documents, ...riderDocuments],
    employment,
    earnings,
  }
}

export async function exportData(userId, actor) {
  const [profile, addresses, orders, storeOrders, payments, wallet, transactions, reviews, tickets, consents, requests, nominee, partner] =
    await Promise.all([
      one(`SELECT id, name, phone, email, birthday, role, referral_code, loyalty_points, notification_preferences,
                  avatar_url, created_at FROM users WHERE id = $1`, [userId]),
      all(`SELECT label, address_line1, address_line2, landmark, city, state, pincode, lat, lng, is_default, created_at
             FROM addresses WHERE user_id = $1`, [userId]),
      all(`SELECT order_number, status, items, subtotal, discount_amount, delivery_fee, tax_amount, total_amount,
                  payment_method, payment_status, delivery_address, delivery_notes, delivery_instructions, created_at, delivered_at
             FROM orders WHERE user_id = $1 ORDER BY created_at DESC`, [userId]),
      all(`SELECT order_number, status, items, total_paise, payment_method, delivery_address, notes, placed_at
             FROM store_orders WHERE customer_user_id = $1 ORDER BY placed_at DESC`, [userId]),
      all(`SELECT order_id, amount, currency, status, method, purpose, refund_amount, refund_status, paid_at, created_at
             FROM payments WHERE user_id = $1 ORDER BY created_at DESC`, [userId]),
      one('SELECT id, balance FROM wallets WHERE user_id = $1', [userId]),
      all(`SELECT t.type, t.amount, t.description, t.status, t.created_at FROM wallet_transactions t
             JOIN wallets w ON w.id = t.wallet_id WHERE w.user_id = $1 ORDER BY t.created_at DESC`, [userId]),
      all('SELECT order_id, rating, vendor_rating, rider_rating, comment, created_at FROM reviews WHERE user_id = $1', [userId]),
      all(`SELECT ticket_ref, title, description, category, status, admin_reply, vendor_reply, created_at
             FROM vendor_support_tickets WHERE user_id = $1`, [userId]),
      all(`SELECT purpose, granted, notice_version AS version, lang, audience, adult_confirmed, at
             FROM user_consents WHERE user_id = $1 ORDER BY seq`, [userId]),
      listRequests(userId),
      getNominee(userId),
      partnerData(userId),
    ])
  audit('privacy_data_exported', actor, 'user', userId)
  return {
    generated_at: new Date().toISOString(),
    profile,
    addresses,
    orders: [...orders, ...storeOrders],
    payments,
    wallet: { balance: wallet?.balance ?? 0, transactions },
    reviews,
    tickets,
    consents,
    requests,
    nominee,
    ...(partner ? { partner } : {}),
  }
}
