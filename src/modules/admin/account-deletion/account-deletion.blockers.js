/**
 * What must be finished before an account can be closed or erased.
 * `db` is anything with query() (the pool helper or a transaction client).
 */
const FINISHED_ORDERS = [
  'DELIVERED', 'CANCELLED', 'REFUNDED', 'PAYMENT_FAILED', 'VENDOR_REJECTED',
  'AUTO_REJECTED', 'CUSTOMER_CANCELLED', 'ADMIN_CANCELLED',
]
const FINISHED_STORE_ORDERS = ['DELIVERED', 'CANCELLED']

export const BLOCKER_MESSAGES = {
  ACTIVE_ORDERS: 'You have an order in progress. Delete your account after it is finished.',
  ACTIVE_JOBS: 'You have a pickup or delivery in progress. Finish it first.',
  VENDOR_ACTIVE_ORDERS: 'Your laundry still has orders in progress. Finish or cancel them first.',
  VENDOR_PENDING_PAYOUT: 'A payout to your laundry is still pending. Try again after it is paid.',
}

/**
 * Laundries this person owns and nobody else runs. Only these are hidden and
 * scrubbed with the account; a shop with another working owner carries on.
 */
export async function findSoleOwnedVendorIds(db, userId) {
  const { rows } = await db.query(
    `WITH mine AS (
       SELECT vendor_id AS id FROM vendor_employees
        WHERE user_id = $1 AND role = 'VENDOR_OWNER' AND is_active = true AND deleted_at IS NULL
       UNION
       SELECT v.id FROM vendors v
        WHERE v.created_by = $1
          AND NOT EXISTS (SELECT 1 FROM vendor_employees e WHERE e.vendor_id = v.id AND e.role = 'VENDOR_OWNER')
     )
     SELECT m.id FROM mine m
      WHERE NOT EXISTS (
        SELECT 1 FROM vendor_employees o JOIN users u ON u.id = o.user_id
         WHERE o.vendor_id = m.id AND o.user_id <> $1 AND o.role = 'VENDOR_OWNER'
           AND o.is_active = true AND o.deleted_at IS NULL
           AND u.is_active = true AND u.deletion_scheduled_at IS NULL)`,
    [userId]
  )
  return rows.map((r) => r.id)
}

export async function findDeletionBlockers(db, userId) {
  const vendorIds = await findSoleOwnedVendorIds(db, userId)
  const { rows: [r] } = await db.query(
    `SELECT
       (EXISTS (SELECT 1 FROM orders WHERE user_id = $1 AND status::text <> ALL($2::text[]))
        OR EXISTS (SELECT 1 FROM store_orders WHERE customer_user_id = $1 AND status <> ALL($3::text[]))
        OR EXISTS (SELECT 1 FROM bulk_orders WHERE user_id = $1 AND status NOT IN ('DRAFT','DELIVERED','CANCELLED'))
       ) AS orders,
       (EXISTS (SELECT 1 FROM orders WHERE (rider_id = $1 OR delivery_partner_id = $1) AND status::text <> ALL($2::text[]))
        OR EXISTS (SELECT 1 FROM order_assignments a JOIN orders o ON o.id = a.order_id
                    WHERE (a.rider_id = $1 OR a.employee_id = $1)
                      AND a.status IN ('ACCEPTED','PICKED_UP','IN_TRANSIT') AND o.status::text <> ALL($2::text[]))
        OR EXISTS (SELECT 1 FROM store_orders s JOIN vendor_employees e
                      ON (e.id = s.pickup_rider_employee_id AND s.status = 'BOOKED')
                      OR (e.id = s.delivery_rider_employee_id AND s.status IN ('READY','OUT_FOR_DELIVERY'))
                    WHERE e.user_id = $1)
       ) AS jobs,
       (EXISTS (SELECT 1 FROM orders WHERE vendor_id = ANY($4::uuid[]) AND status::text <> ALL($2::text[]))
        OR EXISTS (SELECT 1 FROM store_orders WHERE vendor_id = ANY($4::uuid[]) AND status <> ALL($3::text[]))
       ) AS vendor_orders,
       EXISTS (SELECT 1 FROM shop_financials WHERE vendor_id = ANY($4::uuid[])
                 AND payout_status <> 'PAID' AND payout_amount > 0) AS payout`,
    [userId, FINISHED_ORDERS, FINISHED_STORE_ORDERS, vendorIds]
  )
  const codes = [
    r.orders && 'ACTIVE_ORDERS',
    r.jobs && 'ACTIVE_JOBS',
    r.vendor_orders && 'VENDOR_ACTIVE_ORDERS',
    r.payout && 'VENDOR_PENDING_PAYOUT',
  ].filter(Boolean)
  return codes.map((code) => ({ code, message: BLOCKER_MESSAGES[code] }))
}
