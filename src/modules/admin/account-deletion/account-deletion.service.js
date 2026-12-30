import crypto from 'node:crypto'
import { redis } from '../../../config/redis.js'
import { query } from '../../../config/database.js'
import { endAllSessions } from '../../../utils/session-guard.js'
import { logger } from '../../../config/logger.js'
import { emit as emitAudit } from '../../../utils/audit-log.js'
import { AccountDeletionRepository, isPlatformAdmin } from './account-deletion.repository.js'
import { findDeletionBlockers } from './account-deletion.blockers.js'

/** Days between admin approval and the permanent anonymization. */
export const ACCOUNT_DELETION_GRACE_DAYS = 30

/** Wrong or right, this many web attempts per phone number in an hour. */
const WEB_ATTEMPTS_PER_PHONE = 5

const last10 = (phone) => `${phone || ''}`.replace(/\D/g, '').slice(-10)

const ADMIN_REFUSAL = {
  success: false, code: 'FORBIDDEN', message: 'Admin accounts are removed by another administrator, not from here.',
}

function record(action, requestId, actor, after) {
  emitAudit(action, {
    actor_user_id: actor?.userId ?? null,
    actor_role: actor?.role ?? null,
    target_type: 'account_deletion_request',
    target_id: requestId,
    before: null,
    after,
    ip_address: actor?.ip ?? null,
    user_agent: actor?.userAgent ?? null,
  })
}

/** Access tokens, refresh tokens and live connections of the account. */
export async function endSessions(userId) {
  try {
    await endAllSessions(userId)
  } catch (err) {
    logger.warn({ err: err.message, userId }, 'Session cleanup failed during account deletion')
  }
}

/** The same OTP check as login (attempts and locks included), without signing in. */
async function confirmPhoneOtp(phone, challengeId, otp) {
  const { AuthService } = await import('../../auth/auth.service.js')
  const { AuthRepository } = await import('../../auth/auth.repository.js')
  // The challenge is stored under the number as it was typed when the code was requested.
  const { rows } = await query('SELECT phone FROM otp_challenges WHERE id = $1', [challengeId])
  const typed = rows[0] && last10(rows[0].phone) === last10(phone) ? rows[0].phone : phone
  return new AuthService(new AuthRepository()).confirmOtp(typed, challengeId, otp)
}


export class AccountDeletionService {
  constructor(repository = new AccountDeletionRepository()) {
    this.repo = repository
  }

  // ── Customer side ──────────────────────────────────────────────────────────

  async requestDeletion(userId, reason) {
    const user = await this.repo.findUser(userId)
    if (!user || !user.is_active) {
      return { success: false, code: 'NOT_FOUND', message: 'Account not found' }
    }

    const current = await this.repo.findCurrentForUser(userId)
    if (current && (current.status === 'PENDING' || current.status === 'APPROVED')) {
      return {
        success: false,
        code: 'DELETION_ALREADY_REQUESTED',
        message: 'You have already requested account deletion.',
      }
    }

    try {
      const request = await this.repo.create({
        userId,
        reason: reason?.trim() || null,
        customerName: user.name,
        customerPhone: user.phone,
      })
      emitAudit('account_deletion_requested', {
        actor_user_id: userId,
        actor_role: 'CUSTOMER',
        target_type: 'account_deletion_request',
        target_id: request.id,
        before: null,
        after: { id: request.id, status: request.status },
      })
      return { success: true, request }
    } catch (err) {
      // uq_account_deletion_open_per_user: a double-tap raced past the check.
      if (err.code === '23505') {
        return {
          success: false,
          code: 'DELETION_ALREADY_REQUESTED',
          message: 'You have already requested account deletion.',
        }
      }
      throw err
    }
  }

  async getMyRequest(userId) {
    const current = await this.repo.findCurrentForUser(userId)
    return current?.cancelledAt ? null : current
  }

  /** State for the Privacy Centre, with what still has to finish. */
  async getStatus(userId) {
    const current = await this.getMyRequest(userId)
    const status = { PENDING: 'PENDING', APPROVED: 'SCHEDULED', REJECTED: 'REJECTED', COMPLETED: 'COMPLETED' }[current?.status] ?? 'NONE'
    return {
      status,
      requested_at: current?.requestedAt ?? null,
      scheduled_deletion_at: current?.scheduledDeletionAt ?? null,
      blockers: await findDeletionBlockers({ query }, userId),
    }
  }

  /** The signed-in person confirms with an OTP sent to their own number. */
  async deleteWithOtp(userId, { challenge_id: challengeId, otp, reason }, actor) {
    const user = await this.repo.findUser(userId)
    if (!user || user.anonymized_at) return { success: false, code: 'NOT_FOUND', message: 'Account not found' }
    if (isPlatformAdmin(user)) return ADMIN_REFUSAL
    // Checked first so that a blocked request does not use up the code.
    const blockers = await findDeletionBlockers({ query }, userId)
    if (blockers.length) return this._blocked(blockers)
    const checked = await confirmPhoneOtp(user.phone, challengeId, otp)
    if (!checked.success) return { success: false, code: 'INVALID_OTP', message: checked.message }
    return this._scheduleNow(userId, { reason, source: 'APP' }, actor)
  }

  /**
   * The website form, no sign-in. Nothing about any account is said until the
   * OTP is right, and no account is ever created.
   */
  async deleteFromWeb({ phone, challenge_id: challengeId, otp, reason }, actor) {
    const key = `privacy:web-deletion:${crypto.createHash('sha256').update(last10(phone)).digest('hex')}`
    const [[, attempts]] = await redis.multi().incr(key).expire(key, 3600, 'NX').exec()
    if (attempts > WEB_ATTEMPTS_PER_PHONE) {
      return { success: false, code: 'RATE_LIMIT_EXCEEDED', message: 'Too many attempts. Please try again in an hour.' }
    }
    const checked = await confirmPhoneOtp(phone, challengeId, otp)
    if (!checked.success) return { success: false, code: 'INVALID_OTP', message: checked.message }

    const { AuthRepository } = await import('../../auth/auth.repository.js')
    const user = await new AuthRepository().findByPhone(phone)
    if (!user) return { success: false, code: 'ACCOUNT_NOT_FOUND', message: 'There is no LNDRY account for this number.' }
    return this._scheduleNow(user.id, { reason, source: 'WEB' }, { ...actor, userId: user.id, role: user.role })
  }

  async _scheduleNow(userId, { reason, source }, actor) {
    const result = await this.repo.schedule({
      userId, source, reason: reason?.trim() || null, graceDays: ACCOUNT_DELETION_GRACE_DAYS,
    })
    if (result.code === 'ADMIN_ACCOUNT') return ADMIN_REFUSAL
    if (result.code === 'DELETION_BLOCKED') return this._blocked(result.blockers)
    if (result.code) return { success: false, code: result.code, message: 'Account not found' }
    if (!result.already) {
      await endSessions(userId)
      record('account_deletion_scheduled', result.request.id, actor, { status: 'APPROVED', source })
    }
    return { success: true, data: { status: 'SCHEDULED', scheduled_deletion_at: result.request.scheduledDeletionAt } }
  }

  _blocked(blockers) {
    return { success: false, code: 'DELETION_BLOCKED', message: blockers[0].message, blockers }
  }

  /** `DELETE /auth/account` and `DELETE /customer/account` from installed apps. */
  async deleteWithoutOtp(userId, actor) {
    const result = await this.repo.requestAndSignOut(userId)
    if (result.code === 'ADMIN_ACCOUNT') return ADMIN_REFUSAL
    if (result.code) return { success: false, code: result.code, message: 'Account not found' }
    await endSessions(userId)
    record('account_deletion_requested', userId, actor, { status: 'PENDING' })
    return { success: true }
  }

  /** Restores the account completely. Used when the person signs in again and asks to keep it. */
  async cancelForUser(userId) {
    const result = await this.repo.cancel({ userId, cancelledBy: userId })
    if (result.code) return { success: false, code: result.code, message: 'No deletion is waiting for this account.' }
    record('account_deletion_cancelled', result.request.id, { userId }, { status: 'CANCELLED' })
    return { success: true, request: result.request }
  }

  static cancelForUser(userId) {
    return new AccountDeletionService().cancelForUser(userId)
  }

  async cancelByAdmin(id, actor) {
    const result = await this.repo.cancel({ requestId: id, cancelledBy: actor.userId })
    if (result.code) return { success: false, ...this._refusal(result) }
    record('account_deletion_cancelled', id, actor, { status: 'CANCELLED' })
    return { success: true, request: result.request }
  }

  // ── Admin side ─────────────────────────────────────────────────────────────

  async list({ status, search, page = 1, limit = 20 }) {
    const [{ rows, total }, counts] = await Promise.all([
      this.repo.list({ status, search: search?.trim() || undefined, page, limit }),
      this.repo.statusCounts(),
    ])
    return {
      requests: rows,
      counts,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    }
  }

  async approve(id, note, actor) {
    const result = await this.repo.schedule({
      requestId: id,
      adminId: actor.userId,
      note: note?.trim() || null,
      graceDays: ACCOUNT_DELETION_GRACE_DAYS,
    })
    if (result.code) return { success: false, ...this._refusal(result) }
    await endSessions(result.userId)

    emitAudit('account_deletion_approved', {
      actor_user_id: actor.userId,
      actor_role: actor.platformRole || actor.role,
      target_type: 'account_deletion_request',
      target_id: id,
      before: { status: 'PENDING' },
      after: { status: 'APPROVED', scheduledDeletionAt: result.request.scheduledDeletionAt },
      ip_address: actor.ip,
      user_agent: actor.userAgent,
    })
    logger.info({ requestId: id, admin: actor.userId }, 'Account deletion approved')
    return { success: true, request: result.request }
  }

  async reject(id, note, actor) {
    const result = await this.repo.reject(id, { adminId: actor.userId, note: note?.trim() || null })
    if (result.code) return { success: false, ...this._refusal(result) }

    emitAudit('account_deletion_rejected', {
      actor_user_id: actor.userId,
      actor_role: actor.platformRole || actor.role,
      target_type: 'account_deletion_request',
      target_id: id,
      before: { status: 'PENDING' },
      after: { status: 'REJECTED' },
      ip_address: actor.ip,
      user_agent: actor.userAgent,
    })
    return { success: true, request: result.request }
  }

  _refusal(result) {
    switch (result.code) {
      case 'NOT_FOUND':
        return { code: 'NOT_FOUND', message: 'Deletion request not found' }
      case 'INVALID_STATE':
        return {
          code: 'INVALID_STATE',
          message: `This request has already been ${String(result.status).toLowerCase()}.`,
        }
      case 'DELETION_BLOCKED':
        return result.blockers[0].code === 'ACTIVE_ORDERS'
          ? { code: 'ACTIVE_ORDERS_EXIST', message: 'This customer has an order still in progress. Approve once it is finished, or reject the request.' }
          : { code: 'DELETION_BLOCKED', message: result.blockers[0].message }
      case 'ADMIN_ACCOUNT':
        return { code: 'FORBIDDEN', message: ADMIN_REFUSAL.message }
      default:
        return { code: 'ERROR', message: 'Could not process the request' }
    }
  }
}
