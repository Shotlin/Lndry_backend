/** Prefix: /api/v1/admin/privacy. Rights requests, breach register, consent numbers. */
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { success, error } from '../../utils/apiResponse.js'
import { requireStepUp } from '../../middlewares/requireStepUp.js'
import { audit } from './privacy.service.js'
import { NOTICE_VERSION, PURPOSES } from './privacy.notice.js'

/** The Board expects the full report within this time of becoming aware (rule 7). */
const REPORT_HOURS = 72

const tags = ['Admin Privacy']
const params = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } }
const time = { type: 'string', format: 'date-time' }
const text = (maxLength, minLength = 1) => ({ type: 'string', minLength, maxLength })

const AUDIENCE_SQL = {
  ALL: 'true',
  CUSTOMER: `u.role = 'CUSTOMER' AND NOT EXISTS (SELECT 1 FROM vendor_employees e WHERE e.user_id = u.id)`,
  PARTNER: `EXISTS (SELECT 1 FROM vendor_employees e WHERE e.user_id = u.id AND e.role IN ('VENDOR_OWNER','VENDOR_STAFF'))`,
  CAPTAIN: `(u.role = 'RIDER' OR EXISTS (SELECT 1 FROM vendor_employees e WHERE e.user_id = u.id AND e.role = 'VENDOR_RIDER'))`,
}

const actorOf = (request) => ({
  userId: request.user.id,
  role: request.user.platform_role ?? request.user.role,
  ip: request.ip,
  userAgent: request.headers['user-agent'] ?? null,
})

const paging = (total, page, limit) => ({ pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } })

export default async function privacyAdminRoutes(fastify) {
  const admin = [fastify.authenticate, fastify.requireAdmin]
  const notFound = (reply, what) => reply.code(404).send(error(`${what} not found`, 'NOT_FOUND'))

  fastify.get('/requests', {
    preHandler: admin,
    schema: {
      tags,
      querystring: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['OPEN', 'RESOLVED', 'REJECTED'] },
          type: { type: 'string', enum: ['CORRECTION', 'GRIEVANCE', 'ACCESS', 'OTHER'] },
          page: { type: 'integer', minimum: 1, default: 1 },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        },
      },
    },
  }, async (request, reply) => {
    const { status = null, type = null, page, limit } = request.query
    const where = 'WHERE ($1::text IS NULL OR r.status = $1) AND ($2::text IS NULL OR r.type = $2)'
    const [{ rows }, { rows: [count] }] = await Promise.all([
      query(
        `SELECT r.id, r.reference, r.type, r.status, r.message, r.response, r.created_at, r.due_at, r.responded_at,
                r.user_id, u.name AS user_name, u.phone AS user_phone
           FROM privacy_requests r JOIN users u ON u.id = r.user_id ${where}
          ORDER BY (r.status = 'OPEN') DESC, r.due_at LIMIT $3 OFFSET $4`,
        [status, type, limit, (page - 1) * limit]),
      query(`SELECT COUNT(*)::int AS total FROM privacy_requests r ${where}`, [status, type]),
    ])
    return reply.send(success(rows, 'Privacy requests fetched', paging(count.total, page, limit)))
  })

  fastify.post('/requests/:id/respond', {
    preHandler: admin,
    schema: {
      tags,
      params,
      body: {
        type: 'object',
        required: ['response', 'status'],
        properties: { response: text(4000, 2), status: { type: 'string', enum: ['RESOLVED', 'REJECTED'] } },
      },
    },
  }, async (request, reply) => {
    const { response, status } = request.body
    const { rows: [row] } = await query(
      `UPDATE privacy_requests SET response = $2, status = $3, responded_by = $4, responded_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND status = 'OPEN'
        RETURNING id, reference, type, status, message, response, created_at, due_at, responded_at, user_id`,
      [request.params.id, response, status, request.user.id])
    if (!row) {
      const { rows } = await query('SELECT 1 FROM privacy_requests WHERE id = $1', [request.params.id])
      if (!rows.length) return notFound(reply, 'Request')
      return reply.code(409).send(error('This request has already been answered.', 'INVALID_STATE'))
    }
    audit('privacy_request_answered', actorOf(request), 'privacy_request', row.id, { status })
    await query(
      `INSERT INTO notifications (user_id, title, body, type) VALUES ($1, $2, $3, 'general')`,
      [row.user_id, 'We have answered your request', `Open the Privacy Centre to read the reply to ${row.reference}.`])
    return reply.send(success(row, 'Reply saved'))
  })

  fastify.get('/breaches', { preHandler: admin, schema: { tags } }, async (request, reply) => {
    const { rows } = await query('SELECT * FROM data_breaches ORDER BY detected_at DESC LIMIT 200')
    return reply.send(success(rows, 'Breach register fetched'))
  })

  fastify.post('/breaches', {
    preHandler: admin,
    schema: {
      tags,
      body: {
        type: 'object',
        required: ['title', 'description', 'detected_at'],
        properties: { title: text(200, 3), description: text(8000, 3), detected_at: time, affected_scope: text(2000, 0) },
      },
    },
  }, async (request, reply) => {
    const { title, description, detected_at: detectedAt, affected_scope: scope = null } = request.body
    const { rows: [row] } = await query(
      `INSERT INTO data_breaches (title, description, detected_at, report_due_at, affected_scope, created_by)
       VALUES ($1, $2, $3, $3::timestamptz + make_interval(hours => $4), $5, $6) RETURNING *`,
      [title, description, detectedAt, REPORT_HOURS, scope, request.user.id])
    audit('data_breach_recorded', actorOf(request), 'data_breach', row.id, { report_due_at: row.report_due_at })
    return reply.code(201).send(success(row, 'Breach recorded'))
  })

  fastify.patch('/breaches/:id', {
    preHandler: admin,
    schema: {
      tags,
      params,
      body: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['OPEN', 'INVESTIGATING', 'REPORTED', 'CLOSED'] },
          board_informed_at: time,
          board_report_at: time,
          users_informed_at: time,
          notes: text(8000, 0),
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body ?? {}
    const { rows: [row] } = await query(
      `UPDATE data_breaches SET status = COALESCE($2, status), board_informed_at = COALESCE($3, board_informed_at),
              board_report_at = COALESCE($4, board_report_at), users_informed_at = COALESCE($5, users_informed_at),
              notes = COALESCE($6, notes), updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      [request.params.id, body.status ?? null, body.board_informed_at ?? null, body.board_report_at ?? null,
        body.users_informed_at ?? null, body.notes ?? null])
    if (!row) return notFound(reply, 'Breach')
    audit('data_breach_updated', actorOf(request), 'data_breach', row.id, { status: row.status })
    return reply.send(success(row, 'Breach updated'))
  })

  // A safety notice, not marketing: it reaches people whatever their offer settings.
  fastify.post('/breaches/:id/notify-users', {
    preHandler: [...admin, requireStepUp],
    config: { rateLimit: { max: 5, timeWindow: '1 hour' } },
    schema: {
      tags,
      params,
      body: {
        type: 'object',
        required: ['message', 'audience'],
        properties: { message: text(2000, 10), audience: { type: 'string', enum: Object.keys(AUDIENCE_SQL) } },
      },
    },
  }, async (request, reply) => {
    const { message, audience } = request.body
    const { rows: [breach] } = await query('SELECT id FROM data_breaches WHERE id = $1', [request.params.id])
    if (!breach) return notFound(reply, 'Breach')
    const title = 'Important: security notice about your data'
    const { rows } = await query(
      `INSERT INTO notifications (user_id, title, body, type)
       SELECT u.id, $1, $2, 'general' FROM users u
        WHERE u.anonymized_at IS NULL AND u.platform_role IS NULL AND ${AUDIENCE_SQL[audience]}
       RETURNING user_id`,
      [title, message])
    await query('UPDATE data_breaches SET users_informed_at = COALESCE(users_informed_at, NOW()), updated_at = NOW() WHERE id = $1', [breach.id])
    audit('data_breach_users_notified', actorOf(request), 'data_breach', breach.id, { audience, users: rows.length })
    pushInBackground(rows.map((r) => r.user_id), title, message)
    return reply.send(success({ notified: rows.length }, 'Users notified'))
  })

  fastify.get('/consents/summary', { preHandler: admin, schema: { tags } }, async (request, reply) => {
    const { rows } = await query(
      `SELECT purpose, COUNT(*) FILTER (WHERE granted)::int AS granted, COUNT(*) FILTER (WHERE NOT granted)::int AS withdrawn
         FROM (SELECT DISTINCT ON (user_id, purpose) user_id, purpose, granted
                 FROM user_consents ORDER BY user_id, purpose, seq DESC) latest
        GROUP BY purpose`)
    const purposes = PURPOSES.map((purpose) => rows.find((r) => r.purpose === purpose) ?? { purpose, granted: 0, withdrawn: 0 })
    return reply.send(success({ notice_version: NOTICE_VERSION, purposes }, 'Consent summary'))
  })
}

function pushInBackground(userIds, title, body) {
  ;(async () => {
    const { NotificationDispatcher } = await import('../notifications/notification-dispatcher.js')
    const dispatcher = new NotificationDispatcher()
    for (let i = 0; i < userIds.length; i += 500) {
      await dispatcher.sendToUsers(userIds.slice(i, i + 500), { title, body, legacyType: 'general' })
    }
  })().catch((err) => logger.error({ err: err.message }, 'Security notice push failed; the in-app notice was saved'))
}
