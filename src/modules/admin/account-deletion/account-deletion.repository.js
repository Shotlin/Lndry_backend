import { query, getClient } from '../../../config/database.js'
import { ACTIVE_ORDER_STATUSES } from '../../../constants/orderStatus.js'
import { findDeletionBlockers, findSoleOwnedVendorIds } from './account-deletion.blockers.js'
import { eraseUserData } from './account-deletion.erase.js'

const RETURNING = `id, user_id, status, reason, requested_at, reviewed_at, review_note,
                   scheduled_deletion_at, completed_at, cancelled_at, source`

/**
 * Laundry staff created with a password also carry role ADMIN (see
 * utils/session-guard.js); only an ADMIN that is on no shop roster, or has a
 * platform role, runs the platform.
 */
export const isPlatformAdmin = (user) => Boolean(user?.platform_role) || (user?.role === 'ADMIN' && !user?.is_shop_account)

const SHOP_ACCOUNT = 'EXISTS (SELECT 1 FROM vendor_employees e WHERE e.user_id = users.id) AS is_shop_account'

async function inTransaction(fn) {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    const out = await fn(client)
    await client.query(out?.code ? 'ROLLBACK' : 'COMMIT')
    return out
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/** Ends every signed-in session and push registration of the user (inside a transaction). */
async function signOut(client, userId) {
  await client.query(
    `UPDATE users SET session_version = COALESCE(session_version, 1) + 1, fcm_token = NULL, updated_at = NOW()
      WHERE id = $1`,
    [userId]
  )
  await client.query('DELETE FROM fcm_tokens WHERE user_id = $1', [userId])
  await client.query('DELETE FROM devices WHERE user_id = $1', [userId])
}

// Requests store their own name/phone snapshot (scrubbed on completion), so the
// admin list never needs to read the live — possibly anonymized — user row.
const LIST_SELECT = `
  r.id, r.user_id, r.status, r.reason, r.requested_at,
  r.reviewed_at, r.review_note, r.scheduled_deletion_at, r.completed_at,
  r.customer_name, r.customer_phone,
  a.name AS reviewed_by_name,
  COALESCE(w.balance, 0) AS wallet_balance,
  (SELECT COUNT(*) FROM orders o
    WHERE o.user_id = r.user_id AND o.status::text = ANY($1::text[])) AS active_order_count
`

/**
 * Account deletion requests repository (migration 134).
 *
 * Every state transition is a single locked transaction so two admins clicking
 * Approve at once, or an approve racing the worker, can't double-process.
 */
export class AccountDeletionRepository {
  /** The customer's live (PENDING/APPROVED) request, else their most recent one. */
  async findCurrentForUser(userId) {
    const { rows } = await query(
      `SELECT ${RETURNING}
         FROM account_deletion_requests
        WHERE user_id = $1
        ORDER BY (status IN ('PENDING','APPROVED')) DESC, requested_at DESC
        LIMIT 1`,
      [userId]
    )
    return rows[0] ? this._formatCustomer(rows[0]) : null
  }

  async create({ userId, reason, customerName, customerPhone }) {
    const { rows } = await query(
      `INSERT INTO account_deletion_requests (user_id, reason, customer_name, customer_phone)
       VALUES ($1, $2, $3, $4)
       RETURNING id, user_id, status, reason, requested_at, reviewed_at, review_note,
                 scheduled_deletion_at, completed_at`,
      [userId, reason ?? null, customerName ?? null, customerPhone ?? null]
    )
    return this._formatCustomer(rows[0])
  }

  async findUser(userId) {
    const { rows } = await query(
      `SELECT id, name, phone, role, platform_role, is_active, anonymized_at, deletion_scheduled_at, ${SHOP_ACCOUNT}
         FROM users WHERE id = $1`,
      [userId]
    )
    return rows[0] || null
  }

  async list({ status, search, page, limit }) {
    const where = []
    const params = [ACTIVE_ORDER_STATUSES]
    let idx = 2
    if (status) {
      where.push(`r.status = $${idx++}`)
      params.push(status)
    }
    if (search) {
      where.push(`(r.customer_name ILIKE $${idx} OR r.customer_phone ILIKE $${idx})`)
      params.push(`%${search}%`)
      idx++
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

    const countParams = params.slice(1)
    let cIdx = 1
    const countWhere = []
    if (status) countWhere.push(`status = $${cIdx++}`)
    if (search) countWhere.push(`(customer_name ILIKE $${cIdx} OR customer_phone ILIKE $${cIdx})`)
    const { rows: countRows } = await query(
      `SELECT COUNT(*)::int AS total FROM account_deletion_requests
        ${countWhere.length ? `WHERE ${countWhere.join(' AND ')}` : ''}`,
      countParams
    )

    params.push(limit, (page - 1) * limit)
    const { rows } = await query(
      `SELECT ${LIST_SELECT}
         FROM account_deletion_requests r
         LEFT JOIN users a ON a.id = r.reviewed_by
         LEFT JOIN wallets w ON w.user_id = r.user_id
         ${whereSql}
        ORDER BY (r.status = 'PENDING') DESC, r.requested_at DESC
        LIMIT $${idx++} OFFSET $${idx}`,
      params
    )
    return { rows: rows.map((r) => this._formatAdmin(r)), total: countRows[0].total }
  }

  async statusCounts() {
    const { rows } = await query(
      `SELECT status, COUNT(*)::int AS n FROM account_deletion_requests GROUP BY status`
    )
    const out = { PENDING: 0, APPROVED: 0, REJECTED: 0, COMPLETED: 0 }
    for (const r of rows) out[r.status] = r.n
    return out
  }

  /**
   * Closes the account now and starts the grace period: no login, every session
   * ended, own laundry hidden. Everything changed here is noted on the request
   * so that `cancel` can put it back.
   *
   * With `requestId` only that still-PENDING request is scheduled (admin approval
   * and the worker); otherwise the user's open request is used or created.
   */
  async schedule({ userId, requestId = null, graceDays, source = 'APP', reason = null, adminId = null, note = null }) {
    return inTransaction(async (client) => {
      if (requestId) {
        const { rows } = await client.query(
          'SELECT user_id, status FROM account_deletion_requests WHERE id = $1 FOR UPDATE', [requestId])
        if (!rows[0]) return { code: 'NOT_FOUND' }
        if (rows[0].status !== 'PENDING') return { code: 'INVALID_STATE', status: rows[0].status }
        userId = rows[0].user_id
      }
      const { rows: [user] } = await client.query(
        `SELECT id, name, phone, role, platform_role, is_active, anonymized_at, ${SHOP_ACCOUNT}
           FROM users WHERE id = $1 FOR UPDATE`,
        [userId])
      if (!user || user.anonymized_at) return { code: 'NOT_FOUND' }
      if (isPlatformAdmin(user)) return { code: 'ADMIN_ACCOUNT' }

      const { rows: [open] } = await client.query(
        `SELECT ${RETURNING} FROM account_deletion_requests
          WHERE user_id = $1 AND status IN ('PENDING','APPROVED') FOR UPDATE`,
        [userId])
      // Asking twice changes nothing: the first date stands.
      if (open?.status === 'APPROVED') return { request: this._formatCustomer(open), userId, already: true }

      const blockers = await findDeletionBlockers(client, userId)
      if (blockers.length) return { code: 'DELETION_BLOCKED', blockers }

      const vendorIds = await findSoleOwnedVendorIds(client, userId)
      const { rows: vendors } = await client.query(
        `SELECT id, status, is_active, is_open, marketplace_published FROM vendors
          WHERE id = ANY($1::uuid[]) FOR UPDATE`,
        [vendorIds])
      const { rows: [rider] } = await client.query('SELECT is_online FROM rider_profiles WHERE user_id = $1', [userId])
      const restore = { isActive: user.is_active, riderOnline: rider?.is_online ?? null, vendors }

      const id = open?.id ?? (await client.query(
        `INSERT INTO account_deletion_requests (user_id, reason, customer_name, customer_phone, source)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [userId, reason, user.name, user.phone, source])).rows[0].id

      const { rows: [updated] } = await client.query(
        `UPDATE account_deletion_requests
            SET status = 'APPROVED', reviewed_at = NOW(), reviewed_by = $2, review_note = $3,
                reason = COALESCE($6, reason),
                scheduled_deletion_at = NOW() + make_interval(days => $4), restore_state = $5, updated_at = NOW()
          WHERE id = $1
          RETURNING ${RETURNING}`,
        [id, adminId, note, graceDays, JSON.stringify(restore), reason])

      await client.query(
        'UPDATE users SET is_active = false, deletion_scheduled_at = $2 WHERE id = $1',
        [userId, updated.scheduled_deletion_at])
      await signOut(client, userId)
      await client.query('UPDATE rider_profiles SET is_online = false WHERE user_id = $1', [userId])
      if (vendorIds.length) {
        await client.query(
          `UPDATE vendors SET is_active = false, is_open = false, marketplace_published = false, updated_at = NOW()
            WHERE id = ANY($1::uuid[])`,
          [vendorIds])
      }
      return { request: this._formatCustomer(updated), userId }
    })
  }

  /** Stops an open request and puts back what scheduling changed. */
  async cancel({ userId = null, requestId = null, cancelledBy = null }) {
    return inTransaction(async (client) => {
      const { rows: [req] } = await client.query(
        `SELECT id, user_id, status, restore_state FROM account_deletion_requests
          WHERE ${requestId ? 'id = $1' : "user_id = $1 AND status IN ('PENDING','APPROVED')"}
          FOR UPDATE`,
        [requestId ?? userId])
      if (!req) return { code: 'NOT_FOUND' }
      if (!['PENDING', 'APPROVED'].includes(req.status)) return { code: 'INVALID_STATE', status: req.status }

      if (req.status === 'APPROVED') {
        const restore = req.restore_state ?? {}
        await client.query(
          `UPDATE users SET is_active = $2, deletion_scheduled_at = NULL, updated_at = NOW()
            WHERE id = $1 AND anonymized_at IS NULL`,
          [req.user_id, restore.isActive ?? true])
        if (restore.riderOnline) {
          await client.query('UPDATE rider_profiles SET is_online = true WHERE user_id = $1', [req.user_id])
        }
        for (const v of restore.vendors ?? []) {
          // Only undo our own hiding: a shop an admin changed meanwhile stays as the admin left it.
          await client.query(
            `UPDATE vendors SET is_active = $3, is_open = $4, marketplace_published = $5, updated_at = NOW()
              WHERE id = $1 AND status = $2 AND deleted_at IS NULL
                AND is_active = false AND is_open = false AND marketplace_published = false`,
            [v.id, v.status, v.is_active, v.is_open, v.marketplace_published])
        }
      }

      const { rows: [updated] } = await client.query(
        `UPDATE account_deletion_requests
            SET status = 'REJECTED', cancelled_at = NOW(), cancelled_by = $2, restore_state = NULL, updated_at = NOW()
          WHERE id = $1 RETURNING ${RETURNING}`,
        [req.id, cancelledBy])
      return { request: this._formatCustomer(updated), userId: req.user_id }
    })
  }

  /** Old apps ask without an OTP: keep a PENDING request and sign the account out. */
  async requestAndSignOut(userId) {
    return inTransaction(async (client) => {
      const { rows: [user] } = await client.query(
        `SELECT name, phone, role, platform_role, ${SHOP_ACCOUNT} FROM users WHERE id = $1 FOR UPDATE`, [userId])
      if (!user) return { code: 'NOT_FOUND' }
      if (isPlatformAdmin(user)) return { code: 'ADMIN_ACCOUNT' }
      await client.query(
        `INSERT INTO account_deletion_requests (user_id, customer_name, customer_phone, source)
         SELECT $1::uuid, $2::varchar, $3::varchar, 'LEGACY'
          WHERE NOT EXISTS (SELECT 1 FROM account_deletion_requests
                             WHERE user_id = $1::uuid AND status IN ('PENDING','APPROVED'))`,
        [userId, user.name, user.phone])
      await signOut(client, userId)
      return { userId }
    })
  }

  /** Requests made without an OTP that are old enough for the worker to approve. */
  async listStalePending(hours, limit = 500) {
    const { rows } = await query(
      `SELECT id FROM account_deletion_requests
        WHERE status = 'PENDING' AND requested_at <= NOW() - make_interval(hours => $1)
        ORDER BY requested_at LIMIT $2`,
      [hours, limit])
    return rows.map((r) => r.id)
  }

  async reject(id, { adminId, note }) {
    const { rows } = await query(
      `UPDATE account_deletion_requests
          SET status = 'REJECTED', reviewed_at = NOW(), reviewed_by = $2,
              review_note = $3, updated_at = NOW()
        WHERE id = $1 AND status = 'PENDING'
        RETURNING id, user_id, status, reason, requested_at, reviewed_at, review_note,
                  scheduled_deletion_at, completed_at`,
      [id, adminId, note ?? null]
    )
    if (rows[0]) return { request: this._formatCustomer(rows[0]) }

    const { rows: existing } = await query(
      'SELECT status FROM account_deletion_requests WHERE id = $1',
      [id]
    )
    if (!existing[0]) return { code: 'NOT_FOUND' }
    return { code: 'INVALID_STATE', status: existing[0].status }
  }

  /**
   * Worker step: erase one request whose grace period is over, in one
   * transaction. SKIP LOCKED so several workers never collide. Returns null when
   * nothing is due; `blocked` when something new must finish first.
   */
  async anonymizeNextDue(skipIds = []) {
    const client = await getClient()
    let requestId = null
    try {
      await client.query('BEGIN')
      const { rows: [req] } = await client.query(
        `SELECT id, user_id FROM account_deletion_requests
          WHERE status = 'APPROVED' AND scheduled_deletion_at <= NOW() AND id <> ALL($1::uuid[])
          ORDER BY scheduled_deletion_at ASC LIMIT 1
          FOR UPDATE SKIP LOCKED`,
        [skipIds])
      if (!req) {
        await client.query('ROLLBACK')
        return null
      }
      requestId = req.id
      await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [req.user_id])
      // e.g. a counter order or a payout that appeared during the 30 days.
      const blockers = await findDeletionBlockers(client, req.user_id)
      if (blockers.length) {
        await client.query('ROLLBACK')
        return { requestId: req.id, userId: req.user_id, blocked: blockers.map((b) => b.code) }
      }

      const { files } = await eraseUserData(client, req.user_id)
      await client.query(
        `UPDATE account_deletion_requests
            SET status = 'COMPLETED', completed_at = NOW(), customer_name = NULL, reason = NULL, review_note = NULL,
                customer_phone = CASE WHEN customer_phone IS NULL THEN NULL
                                      ELSE '••••••' || right(customer_phone, 4) END,
                restore_state = NULL, pending_files = $2, updated_at = NOW()
          WHERE id = $1`,
        [req.id, files.length ? JSON.stringify(files) : null])
      await client.query('COMMIT')
      return { requestId: req.id, userId: req.user_id, files }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw Object.assign(err, { requestId })
    } finally {
      client.release()
    }
  }

  async setPendingFiles(requestId, files) {
    await query('UPDATE account_deletion_requests SET pending_files = $2 WHERE id = $1',
      [requestId, files.length ? JSON.stringify(files) : null])
  }

  async listPendingFiles(limit = 50) {
    const { rows } = await query(
      `SELECT id, pending_files FROM account_deletion_requests WHERE pending_files IS NOT NULL
        ORDER BY completed_at LIMIT $1`,
      [limit])
    return rows
  }

  _formatCustomer(row) {
    return {
      id: row.id,
      status: row.status,
      reason: row.reason,
      requestedAt: row.requested_at,
      reviewedAt: row.reviewed_at,
      reviewNote: row.review_note,
      scheduledDeletionAt: row.scheduled_deletion_at,
      completedAt: row.completed_at,
      cancelledAt: row.cancelled_at ?? null,
    }
  }

  _formatAdmin(row) {
    return {
      ...this._formatCustomer(row),
      userId: row.user_id,
      customerName: row.customer_name,
      customerPhone: row.customer_phone,
      reviewedByName: row.reviewed_by_name,
      walletBalance: Number(row.wallet_balance),
      activeOrderCount: Number(row.active_order_count),
    }
  }
}
