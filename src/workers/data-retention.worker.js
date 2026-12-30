/**
 * Data Retention Worker (daily, small batches).
 *
 * Removes what has passed its keeping time: archived records of erased
 * accounts, used-up OTP challenges and abandoned checkout drafts. Audit logs,
 * consent history and orders are never removed here.
 */
import { query } from '../config/database.js'
import { logger } from '../config/logger.js'

const POLL_INTERVAL_MS = 24 * 60 * 60 * 1000
const BATCH = 500
const MAX_BATCHES = 40

const PURGES = {
  retainedRecords: `DELETE FROM retained_records WHERE id IN
    (SELECT id FROM retained_records WHERE retain_until < NOW() LIMIT $1)`,
  otpChallenges: `DELETE FROM otp_challenges WHERE id IN
    (SELECT id FROM otp_challenges WHERE expires_at < NOW() - INTERVAL '1 day' LIMIT $1)`,
  // A draft a payment or an order points to is part of the money record.
  expiredDrafts: `DELETE FROM order_drafts WHERE id IN
    (SELECT d.id FROM order_drafts d
      WHERE d.created_at < NOW() - INTERVAL '90 days'
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_draft_id = d.id)
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = d.id)
      LIMIT $1)`,
}

let _intervalHandle = null

export async function runDataRetention() {
  const removed = {}
  for (const [name, sql] of Object.entries(PURGES)) {
    removed[name] = 0
    try {
      for (let i = 0; i < MAX_BATCHES; i++) {
        const { rowCount } = await query(sql, [BATCH])
        removed[name] += rowCount
        if (rowCount < BATCH) break
      }
    } catch (err) {
      logger.error({ err: err.message, purge: name }, 'Data retention purge failed')
    }
  }
  return removed
}

export function startDataRetentionWorker() {
  if (_intervalHandle) return
  logger.info('Data retention worker started (daily)')
  const run = () => runDataRetention()
    .then((removed) => logger.info({ removed }, 'Data retention run finished'))
    .catch((err) => logger.error({ err: err.message }, 'Data retention worker error'))
  _intervalHandle = setInterval(run, POLL_INTERVAL_MS)
  _intervalHandle.unref?.()
  run()
}

export function stopDataRetentionWorker() {
  if (_intervalHandle) {
    clearInterval(_intervalHandle)
    _intervalHandle = null
    logger.info('Data retention worker stopped')
  }
}
