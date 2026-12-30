/**
 * Account Deletion Worker
 *
 * Runs hourly:
 *   1. requests made without an OTP (older apps) are approved after 24 hours
 *      when nothing blocks them;
 *   2. accounts whose 30-day grace period has ended are erased, one transaction each;
 *   3. stored files that could not be removed earlier are retried.
 * Idempotent and multi-instance safe (row locks, SKIP LOCKED).
 */
import { logger } from '../config/logger.js'
import { AccountDeletionRepository } from '../modules/admin/account-deletion/account-deletion.repository.js'
import { ACCOUNT_DELETION_GRACE_DAYS, endSessions } from '../modules/admin/account-deletion/account-deletion.service.js'
import { removeStoredFiles } from '../modules/admin/account-deletion/account-deletion.files.js'
import { emit as emitAudit } from '../utils/audit-log.js'

const POLL_INTERVAL_MS = 60 * 60 * 1000 // 1 hour
const MAX_PER_RUN = 50
const PENDING_APPROVAL_HOURS = 24

let _intervalHandle = null

export function startAccountDeletionWorker() {
  if (_intervalHandle) return
  logger.info('Account deletion worker started (polling hourly)')

  const run = () => processDueAccountDeletions().catch((err) =>
    logger.error({ err: err.message }, 'Account deletion worker poll error'))
  _intervalHandle = setInterval(run, POLL_INTERVAL_MS)
  _intervalHandle.unref?.()
  run()
}

export function stopAccountDeletionWorker() {
  if (_intervalHandle) {
    clearInterval(_intervalHandle)
    _intervalHandle = null
    logger.info('Account deletion worker stopped')
  }
}

function record(action, requestId) {
  emitAudit(action, {
    actor_user_id: null,
    actor_role: 'SYSTEM',
    target_type: 'account_deletion_request',
    target_id: requestId,
    before: null,
    after: { status: action === 'account_deletion_completed' ? 'COMPLETED' : 'APPROVED' },
  })
}

export async function approvePendingDeletions(repo = new AccountDeletionRepository()) {
  let done = 0
  for (const id of await repo.listStalePending(PENDING_APPROVAL_HOURS)) {
    try {
      const result = await repo.schedule({ requestId: id, graceDays: ACCOUNT_DELETION_GRACE_DAYS })
      if (result.code) continue // blocked or already decided: stays for the next run
      await endSessions(result.userId)
      record('account_deletion_approved', id)
      done++
    } catch (err) {
      logger.error({ err: err.message, requestId: id }, 'Could not schedule a pending account deletion')
    }
  }
  return done
}

export async function processDueAccountDeletions(repo = new AccountDeletionRepository()) {
  await approvePendingDeletions(repo)

  let done = 0
  const skip = []
  while (done + skip.length < MAX_PER_RUN) {
    let result
    try {
      result = await repo.anonymizeNextDue(skip)
    } catch (err) {
      if (err.code === 'ENCRYPTION_KEY_MISSING') {
        logger.error('Account erasure postponed: SETTINGS_ENCRYPTION_KEY is not configured. Nothing was erased.')
        break
      }
      logger.error({ err: err.message, requestId: err.requestId }, 'Account erasure failed; nothing of this account was changed')
      if (!err.requestId) break
      skip.push(err.requestId)
      continue
    }
    if (!result) break
    if (result.blocked) {
      logger.warn({ requestId: result.requestId, blockers: result.blocked }, 'Account erasure postponed')
      skip.push(result.requestId)
      continue
    }
    done++
    await endSessions(result.userId)
    record('account_deletion_completed', result.requestId)
    if (result.files.length) await repo.setPendingFiles(result.requestId, await removeStoredFiles(result.files))
    logger.info({ requestId: result.requestId }, 'Account erased after the grace period')
  }

  for (const row of await repo.listPendingFiles()) {
    await repo.setPendingFiles(row.id, await removeStoredFiles(row.pending_files))
  }
  return done
}
