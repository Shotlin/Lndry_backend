import { success, error } from '../../utils/apiResponse.js'

/**
 * Vendor Rider controller — thin HTTP layer for the rider job-fulfillment surface.
 */
export class VendorRiderController {
  constructor(service) {
    this.service = service
  }

  async listJobs(request, reply) {
    try {
      const result = await this.service.listJobs(request.user.id)
      return reply.send(success(result, 'Jobs fetched'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async getJobDetail(request, reply) {
    try {
      const result = await this.service.getJobDetail(request.user.id, request.params.orderId)
      return reply.send(success(result, 'Job detail fetched'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async listOffers(request, reply) {
    try {
      const result = await this.service.listOffers(request.user.id)
      return reply.send(success(result, 'Offers fetched'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async acceptOffer(request, reply) {
    try {
      const result = await this.service.acceptOffer(request.user.id, request.params.orderId)
      return reply.send(success(result, 'Offer accepted'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async declineOffer(request, reply) {
    try {
      const result = await this.service.declineOffer(request.user.id, request.params.orderId)
      return reply.send(success(result, 'Offer declined'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async startPickup(request, reply) {
    try {
      const result = await this.service.startPickup(request.user.id, request.params.orderId)
      return reply.send(success(result, 'Pickup started'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async startDelivery(request, reply) {
    try {
      const result = await this.service.startDelivery(request.user.id, request.params.orderId)
      return reply.send(success(result, 'Delivery started'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async submitMeasurements(request, reply) {
    try {
      const result = await this.service.submitMeasurements(request.user.id, request.params.orderId, {
        confirmedWeightKg: request.body.confirmed_weight_kg,
        lines: (request.body.lines || []).map((l) => ({
          order_line_id: l.order_line_id,
          confirmed_quantity: l.confirmed_quantity,
        })),
      })
      return reply.send(success(result, 'Measurements recorded'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async submitPickupPhotos(request, reply) {
    try {
      const result = await this.service.submitPickupPhotos(
        request.user.id,
        request.params.orderId,
        request.body.photos
      )
      return reply.send(success(result, 'Pickup photos saved'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async verifyPickupOtp(request, reply) {
    try {
      const result = await this.service.verifyPickupOtp(
        request.user.id,
        request.params.orderId,
        request.body.otp
      )
      return reply.send(success(result, 'Pickup confirmed'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async createPaymentQr(request, reply) {
    try {
      return reply.send(success(await this.service.createPaymentQr(request.user.id, request.params.orderId), 'QR ready'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async getPaymentQrStatus(request, reply) {
    try {
      return reply.header('Cache-Control', 'no-store')
        .send(success(await this.service.getPaymentQrStatus(request.user.id, request.params.orderId), 'Payment status'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async collectBalance(request, reply) {
    try {
      const result = await this.service.collectBalance(request.user.id, request.params.orderId)
      return reply.send(success(result, 'Balance collected'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async submitDeliveryPhotos(request, reply) {
    try {
      const result = await this.service.submitDeliveryPhotos(
        request.user.id,
        request.params.orderId,
        request.body.photos
      )
      return reply.send(success(result, 'Delivery photos saved'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }

  async verifyDeliveryOtp(request, reply) {
    try {
      const result = await this.service.verifyDeliveryOtp(
        request.user.id,
        request.params.orderId,
        request.body.otp
      )
      return reply.send(success(result, 'Delivery confirmed'))
    } catch (err) {
      return reply.code(err.statusCode || 500).send(error(err.message, err.code || 'INTERNAL_ERROR'))
    }
  }
}
