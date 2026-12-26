import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { getRazorpay } from '../../config/razorpay.js'
import { getOrderBalanceDuePaise } from '../../utils/order-balance.js'
import { PaymentsRepository } from './payments.repository.js'
import { PaymentSettlement } from './payments.settlement.js'
import { createGatewayQr } from './captain-qr.gateway.js'

const VALID_MINUTES = 20
// A captain watches the screen: ask the gateway often, but not on every poll.
const GATEWAY_CHECK_MS = 3000

const fail = (statusCode, code, message) => ({ statusCode, code, message })

/** The admin's switch (dashboard → Settings → Payments). Off until it is turned on. */
export async function isCaptainQrEnabled() {
  try {
    const { rows } = await query(`SELECT value FROM app_settings WHERE key = 'captain_qr_enabled'`)
    return rows[0]?.value === true || rows[0]?.value === 'true'
  } catch (err) {
    logger.warn({ err: err.message }, 'Could not read the captain QR switch — treating it as off')
    return false
  }
}

const toDto = (payment) => ({
  payment_id: payment.id,
  kind: payment.metadata?.qr?.kind,
  data: payment.metadata?.qr?.data ?? null,
  image_url: payment.metadata?.qr?.imageUrl ?? null,
  amount_paise: Math.round(payment.amount * 100),
  expires_at: payment.expiresAt,
})

export class CaptainQrService {
  constructor({ repo = new PaymentsRepository(), settlement } = {}) {
    this.repo = repo
    this.settlement = settlement || new PaymentSettlement({ repo })
  }

  /** The order's open QR when it still fits, else a new one for exactly what is left to pay. */
  async createOrReuse(orderId, captainId) {
    if (!(await isCaptainQrEnabled())) throw fail(403, 'QR_DISABLED', 'QR payment is turned off right now. Please ask the customer to pay in the LNDRY app.')

    const { rows } = await query(`SELECT id, order_number, user_id, status FROM orders WHERE id = $1`, [orderId])
    const order = rows[0]
    if (!order) throw fail(404, 'ORDER_NOT_FOUND', 'Order not found')
    if (!['OUT_FOR_DELIVERY', 'DELIVERY_OTP_VERIFIED'].includes(order.status)) throw fail(400, 'NOT_OUT_FOR_DELIVERY', 'Start the delivery first, then show the QR.')

    const balancePaise = await getOrderBalanceDuePaise(orderId)
    if (balancePaise === 0) throw fail(400, 'NO_BALANCE_DUE', 'This order is already paid.')

    const open = await this.repo.findOpenQr(orderId)
    if (open && Math.round(open.amount * 100) === balancePaise) return toDto(open)

    const rzp = await getRazorpay()
    if (!rzp) throw fail(503, 'PAYMENTS_NOT_CONFIGURED', 'Online payment is not set up yet.')
    // An older QR for another amount must not stay payable next to the new one.
    await this.settlement.closeOpenQrs(orderId)

    let qr
    try {
      qr = await createGatewayQr(rzp.client, {
        amountPaise: balancePaise, orderId, orderNumber: order.order_number, expiresAt: new Date(Date.now() + VALID_MINUTES * 60 * 1000),
      })
    } catch (err) {
      logger.error({ err: err?.error?.description || err?.message, orderId }, 'Creating the captain QR failed')
      throw fail(502, 'QR_FAILED', 'The QR could not be made. Please try again.')
    }
    const payment = await this.repo.create({
      orderId,
      userId: order.user_id,
      razorpayOrderId: qr.ref,
      amount: balancePaise / 100,
      status: 'PENDING',
      expiresAt: qr.expiresAt,
      purpose: 'BALANCE',
      metadata: { source: 'CAPTAIN_QR', captainId, qr: { kind: qr.kind, data: qr.data, imageUrl: qr.imageUrl } },
    })
    logger.info({ paymentId: payment.id, orderId, kind: qr.kind }, 'Captain QR created')
    return toDto(payment)
  }

  /** PAID however the customer paid: this QR, the LNDRY app, the wallet or cash. */
  async status(orderId) {
    let balancePaise = await getOrderBalanceDuePaise(orderId)
    let payment = null
    if (balancePaise > 0) {
      payment = await this.repo.findLatestQr(orderId)
      const last = payment?.lastGatewayCheckAt ? new Date(payment.lastGatewayCheckAt).getTime() : 0
      if (payment && ['PENDING', 'EXPIRED'].includes(payment.status) && Date.now() - last > GATEWAY_CHECK_MS) {
        await this.settlement.checkGateway(payment, { source: 'captain-qr' })
        balancePaise = await getOrderBalanceDuePaise(orderId)
      }
    }
    const expired = !payment || payment.status !== 'PENDING' || new Date(payment.expiresAt) <= new Date()
    return { status: balancePaise === 0 ? 'PAID' : expired ? 'EXPIRED' : 'WAITING', balance_due_paise: balancePaise }
  }
}
