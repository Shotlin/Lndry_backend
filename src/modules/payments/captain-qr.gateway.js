import { logger } from '../../config/logger.js'

/**
 * The QR a delivery captain shows when the customer cannot pay in the LNDRY app.
 *
 * Two gateway products can stand behind it, both for one exact amount:
 *   UPI   Razorpay's UPI QR. Any UPI app scans it. Razorpay switches this product on per
 *         account, on request.
 *   LINK  a Razorpay payment page, shown as a QR and scanned with the phone's camera. Works on
 *         every account, so it stands in while UPI QR is not available.
 *
 * Their ids (`qr_…`, `plink_…`) live in payments.razorpay_order_id, so the status poll, the
 * reconciliation worker, expiry and the webhook handle them like any other gateway order.
 */

export const isQrRef = (ref) => /^(qr|plink)_/.test(String(ref || ''))

const reason = (err) => err?.error?.description || err?.message || String(err)

/** @returns {Promise<{ ref: string, kind: 'UPI'|'LINK', data: string|null, imageUrl: string|null, expiresAt: Date }>} */
export async function createGatewayQr(client, { amountPaise, orderId, orderNumber, expiresAt }) {
  const until = Math.floor(expiresAt.getTime() / 1000)
  try {
    const qr = await client.qrCode.create({
      type: 'upi_qr',
      name: `LNDRY ${orderNumber}`,
      usage: 'single_use',
      fixed_amount: true,
      payment_amount: amountPaise,
      description: `Order ${orderNumber}`,
      close_by: until,
      notes: { orderId },
    })
    return { ref: qr.id, kind: 'UPI', data: qr.image_content || null, imageUrl: qr.image_url || null, expiresAt: qr.close_by ? new Date(qr.close_by * 1000) : expiresAt }
  } catch (err) {
    logger.warn({ err: reason(err), orderId }, 'UPI QR is not available on this Razorpay account — using a payment page')
  }
  const link = await client.paymentLink.create({
    amount: amountPaise,
    currency: 'INR',
    accept_partial: false,
    expire_by: until,
    // Must be new every time; the order number alone is not when the QR is made again.
    reference_id: `${orderNumber}-${until}`.slice(-40),
    description: `LNDRY order ${orderNumber}`,
    notify: { sms: false, email: false },
    reminder_enable: false,
    notes: { orderId },
  })
  return { ref: link.id, kind: 'LINK', data: link.short_url, imageUrl: null, expiresAt }
}

/** Every payment attempt on it, in the shape of `orders.fetchPayments`. */
export async function fetchQrPayments(client, ref) {
  if (ref.startsWith('plink_')) {
    const link = await client.paymentLink.fetch(ref)
    return (link?.payments || []).map((p) => ({ ...p, id: p.payment_id || p.id }))
  }
  const res = await client.qrCode.fetchAllPayments(ref, {})
  return Array.isArray(res?.items) ? res.items : []
}

export async function closeGatewayQr(client, ref) {
  return ref.startsWith('plink_') ? client.paymentLink.cancel(ref) : client.qrCode.close(ref)
}
