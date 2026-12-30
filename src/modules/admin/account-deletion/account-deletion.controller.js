import { success, error } from '../../../utils/apiResponse.js'

const STATUS_BY_CODE = {
  NOT_FOUND: 404,
  INVALID_STATE: 409,
  ACTIVE_ORDERS_EXIST: 409,
  DELETION_BLOCKED: 409,
  FORBIDDEN: 403,
  ACCOUNT_NOT_FOUND: 404,
  INVALID_OTP: 400,
  RATE_LIMIT_EXCEEDED: 429,
  DELETION_ALREADY_REQUESTED: 409,
}

export class AccountDeletionController {
  constructor(service) {
    this.service = service
  }

  // Privacy Centre and website form
  async status(request, reply) {
    return reply.code(200).send(success(await this.service.getStatus(request.user.id), 'Account deletion status fetched'))
  }

  async deleteWithOtp(request, reply) {
    return this._scheduled(reply, await this.service.deleteWithOtp(request.user.id, request.body, this._actorCtx(request)))
  }

  async deleteFromWeb(request, reply) {
    return this._scheduled(reply, await this.service.deleteFromWeb(request.body, this._actorCtx(request)))
  }

  _scheduled(reply, result) {
    if (result.success) {
      reply.clearCookie('refreshToken', { path: '/api/v1/auth' })
      return reply.code(201).send(success(result.data, 'Your account will be deleted in 30 days.'))
    }
    if (result.blockers) {
      return reply.code(409).send({ ...error(result.message, result.code), data: { blockers: result.blockers } })
    }
    return this._fail(reply, result)
  }

  async cancel(request, reply) {
    const result = await this.service.cancelByAdmin(request.params.id, this._actorCtx(request))
    if (!result.success) return this._fail(reply, result)
    return reply.code(200).send(success(result.request, 'Deletion cancelled and the account restored'))
  }

  _actorCtx(request) {
    return {
      userId: request.user?.id ?? null,
      role: request.user?.role ?? null,
      platformRole: request.user?.platform_role ?? request.user?.platformRole ?? null,
      ip: request.ip ?? null,
      userAgent: request.headers?.['user-agent'] ?? null,
    }
  }

  _fail(reply, result) {
    return reply.code(STATUS_BY_CODE[result.code] ?? 400).send(error(result.message, result.code))
  }

  // Customer
  async requestDeletion(request, reply) {
    const result = await this.service.requestDeletion(request.user.id, request.body?.reason)
    if (!result.success) return this._fail(reply, result)
    return reply.code(201).send(success(result.request, 'Account deletion request sent.'))
  }

  async getMine(request, reply) {
    const current = await this.service.getMyRequest(request.user.id)
    return reply.code(200).send(success(current, 'Account deletion status fetched'))
  }

  // Admin
  async list(request, reply) {
    const { requests, counts, pagination } = await this.service.list(request.query)
    return reply.code(200).send(success(requests, 'Deletion requests fetched', { pagination, counts }))
  }

  async approve(request, reply) {
    const result = await this.service.approve(request.params.id, request.body?.note, this._actorCtx(request))
    if (!result.success) return this._fail(reply, result)
    return reply.code(200).send(success(result.request, 'Deletion approved — the 30-day period has started'))
  }

  async reject(request, reply) {
    const result = await this.service.reject(request.params.id, request.body?.note, this._actorCtx(request))
    if (!result.success) return this._fail(reply, result)
    return reply.code(200).send(success(result.request, 'Deletion request rejected'))
  }
}
