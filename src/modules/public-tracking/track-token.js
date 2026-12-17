import crypto from 'node:crypto'

// A tracking link is the order id plus an HMAC of it. Nothing is stored: the server can recognise its own
// links, and nobody can make a link for an order id they only guessed. Not a login: it only ever opens the
// whitelisted, read-only status view in tracking.service.js.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function secret() {
  const key = process.env.TRACKING_LINK_SECRET || process.env.JWT_ACCESS_SECRET
  if (!key) throw new Error('A secret is needed to sign tracking links')
  return key
}
const mac = (orderId) => crypto.createHmac('sha256', secret()).update(`track:v1:${orderId}`).digest().subarray(0, 12)

export function signTrackToken(orderId) {
  if (!UUID.test(String(orderId))) throw new Error('Not an order id')
  const id = Buffer.from(String(orderId).replaceAll('-', ''), 'hex')
  return `${id.toString('base64url')}.${mac(String(orderId).toLowerCase()).toString('base64url')}`
}

/** The order id inside a genuine link, or null. Every failure looks the same. */
export function verifyTrackToken(token) {
  const [idPart, macPart, extra] = String(token || '').split('.')
  if (!idPart || !macPart || extra !== undefined) return null
  const raw = Buffer.from(idPart, 'base64url')
  if (raw.length !== 16) return null
  const hex = raw.toString('hex')
  const orderId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  const given = Buffer.from(macPart, 'base64url')
  const wanted = mac(orderId)
  return given.length === wanted.length && crypto.timingSafeEqual(given, wanted) ? orderId : null
}
