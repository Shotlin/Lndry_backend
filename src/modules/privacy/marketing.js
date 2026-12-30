/**
 * For promotional sends outside campaigns (those filter in
 * admin/notifications/audience.js). Order status messages never ask this.
 */
import { query } from '../../config/database.js'

export const MARKETING_OFF_MESSAGE = 'This person has turned off offers and promotional messages, so it was not sent.'

/** True when the person's latest MARKETING choice is "no". No choice recorded means not withdrawn. */
export async function hasWithdrawnMarketing(userId) {
  const { rows } = await query(
    `SELECT granted FROM user_consents WHERE user_id = $1 AND purpose = 'MARKETING' ORDER BY seq DESC LIMIT 1`,
    [userId])
  return rows[0]?.granted === false
}
