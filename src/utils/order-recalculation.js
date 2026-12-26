/**
 * Shared order-line recalculation math, used by the rider's immediate
 * doorstep weigh-in (applies instantly, no customer approval) and the
 * vendor's authoritative reconciliation (staged, requires customer accept).
 *
 * Extracted from the pre-existing (and, until this change, non-functional)
 * `reconcileReceipt` in vendor-orders.service.js. Real bugs fixed along
 * the way:
 *   1. The old weight-adjustment target line was picked via
 *      `.find(l => l.rate_paise > 0)` — nearly every line matches that, not
 *      just the continuous-unit one. This version filters on
 *      `CONTINUOUS_UNITS` (kg, sqft).
 *   2. When `confirmed_lines` was supplied, the old subtotal was summed only
 *      over the lines explicitly mentioned — any other line on the order
 *      silently dropped out of the total. This version always recomputes
 *      the full subtotal over every line on the order, applying corrections
 *      where supplied and falling back to the existing confirmed/estimated
 *      quantity otherwise — which is also what makes it safe to supply a
 *      weight/area correction and line corrections in the same call.
 *   3. Continuous-unit lines (kg, sqft) take an exact decimal correction
 *      (e.g. 1.2 kg) priced as `rate_paise * decimal_quantity` — not rounded
 *      to a whole unit. Piece-priced lines stay whole-number counts,
 *      corrected via +/- like normal item quantities.
 *
 * Reclassification (vendor-only — the rider never reclassifies, only
 * corrects quantity/weight): `reclassifications` lets a line's service
 * change entirely (e.g. a customer picked "Wash & Fold" per-kg for a
 * garment the vendor determines is actually a delicate dry-clean item
 * priced per-piece). The caller resolves the new rate/unit/name against
 * this vendor's own `vendor_service_rates` *before* calling this function —
 * kept here as a plain data lookup so this function stays a pure sync
 * calculation with no DB access.
 *
 * New lines (vendor-only, same reasoning as reclassification): `newLines`
 * adds a service to the order that wasn't there at checkout — either a
 * wholly new addition, or the destination for a *partial* quantity moved
 * out of an existing continuous-unit line (the vendor reduces that line's
 * kg/sqft via `confirmedWeightKg` and adds the moved garments here under
 * whatever service/quantity they actually belong to — reclassification only
 * ever converts 100% of a line, this is what covers "some of it moves").
 * Each entry needs no `order_line_id` (it doesn't exist yet) — it's staged
 * in `order_reconciliations.line_changes` with `order_line_id: null` and
 * only actually INSERTed into `order_lines` once the customer accepts.
 */

// Units priced by a continuous measurement rather than a discrete count —
// corrected via an exact decimal (kg or sq ft), never a rounded whole
// number. Anything else (e.g. 'piece'/'item') is a discrete count.
export const CONTINUOUS_UNITS = new Set(['kg', 'sqft', 'meter'])

/** What one express group costs: its flat fee, or a share of the price of the items in it. */
export function speedFeePaise(speed, itemsPaise) {
  return speed.feeType === 'PERCENT'
    ? Math.round((itemsPaise * Number(speed.percentBps || 0)) / 10000)
    : Number(speed.feePaise || 0)
}

/** The stored form of a chosen speed. Percent terms are kept so the fee follows the bill. */
export function expressTerms(speed, itemsPaise) {
  return {
    id: speed.id,
    name: speed.name,
    fee_paise: speedFeePaise(speed, itemsPaise),
    ...(speed.feeType === 'PERCENT' ? { fee_type: 'PERCENT', percent_bps: Number(speed.percentBps || 0) } : {}),
  }
}

/**
 * The express/regular choice made on a bill, applied to an order's fee breakdown.
 * `choice` null/undefined = leave the order's own choice; `is_default` = regular (no fee).
 */
export function applyExpressChoice(feeBreakdown, choice) {
  if (!choice) return feeBreakdown
  const { express_type: _dropped, keeps_booked_discount: _old, ...others } = feeBreakdown
  const rest = choice.keeps_booked_discount ? { ...others, keeps_booked_discount: true } : others
  // The 60-minute pickup is its own service: changing the washing speed never removes it.
  const pickupFeePaise = Number(feeBreakdown.express_pickup_fee_paise || 0)
  if (choice.is_default) return { ...rest, express_fee_paise: pickupFeePaise }
  return {
    ...rest,
    express_type: {
      id: choice.id, name: choice.name, fee_paise: choice.fee_paise,
      ...(choice.percent_bps != null && !choice.groups ? { fee_type: 'PERCENT', percent_bps: choice.percent_bps } : {}),
      ...(choice.groups ? { groups: choice.groups } : {}),
    },
    express_fee_paise: choice.fee_paise + pickupFeePaise,
  }
}

/** The express part of a re-priced bill. The older unnamed express-pickup fee was never part of it. */
export function billedExpressFeePaise(feeBreakdown) {
  return feeBreakdown.express_type || feeBreakdown.express_pickup_fee_paise ? Number(feeBreakdown.express_fee_paise || 0) : 0
}

/**
 * Tax and discount on a re-priced bill. Correcting the items drops them (the coupon was worked
 * out on the booked items); a bill that only sorts the same clothes into speeds keeps them.
 */
export function billedTaxAndDiscount(feeBreakdown) {
  return feeBreakdown.keeps_booked_discount
    ? { taxPaise: Number(feeBreakdown.tax_paise || 0), discountPaise: Number(feeBreakdown.discount_paise || 0) }
    : { taxPaise: 0, discountPaise: 0 }
}

/** The service-speed fee alone, without any express pickup. */
export function serviceExpressFeePaise(feeBreakdown) {
  return feeBreakdown.express_type
    ? Number(feeBreakdown.express_fee_paise || 0) - Number(feeBreakdown.express_pickup_fee_paise || 0)
    : 0
}

/**
 * The charges on an order's bill that have no order column that stays right after a re-evaluation:
 * express (one entry per speed), 60-minute pickup, tax and discount. Together with the items,
 * delivery and platform fee they add up to the total, so the customer app can print every row.
 */
export function billCharges(feeBreakdown) {
  const fb = feeBreakdown || {}
  const reEvaluated = fb.original_subtotal_paise != null
  const { taxPaise, discountPaise } = reEvaluated
    ? billedTaxAndDiscount(fb)
    : { taxPaise: Number(fb.tax_paise || 0), discountPaise: Number(fb.discount_paise || 0) }
  const expressPaise = reEvaluated ? billedExpressFeePaise(fb) : Number(fb.express_fee_paise || 0)
  const expressCharges = (expressSummary(fb).express_groups || []).map((g) => ({ name: g.name, feePaise: Number(g.fee_paise || 0) }))
  return {
    expressCharges,
    expressPickupFeePaise: expressPaise - expressCharges.reduce((sum, g) => sum + g.feePaise, 0),
    billedTaxPaise: taxPaise,
    billedDiscountPaise: discountPaise,
  }
}

/** What the apps show about express on a bill: one total, and one entry per group. */
export function expressSummary(feeBreakdown) {
  const { discountPaise } = billedTaxAndDiscount(feeBreakdown)
  const discount = discountPaise > 0 ? { bill_discount_paise: discountPaise } : {}
  const type = feeBreakdown.express_type
  if (!type) return discount
  const feePaise = serviceExpressFeePaise(feeBreakdown)
  const percent = type.percent_bps != null && !type.groups ? { fee_type: 'PERCENT', percent_bps: type.percent_bps } : {}
  return {
    ...percent,
    ...discount,
    express_type_id: type.id,
    express_type_name: type.name,
    express_fee_paise: feePaise,
    express_groups: type.groups || [{ id: type.id, name: type.name, fee_paise: feePaise, ...percent }],
  }
}

/**
 * The express choice of a bill sorted into groups. Each express speed used by at least one line
 * is one group: a flat fee is charged once, a percentage is taken on that group's items only.
 * `totals[i]` is the price of `billLines[i]`.
 */
export function expressChoiceFromLines(billLines, speeds, totals) {
  const groups = speeds
    .filter((s) => !s.isDefault && billLines.some((l) => l.serviceSpeedId === s.id))
    .map((s) => expressTerms(s, billLines.reduce((sum, l, i) => (l.serviceSpeedId === s.id ? sum + totals[i] : sum), 0)))
  if (groups.length === 0) return { is_default: true }
  return {
    id: groups[0].id,
    name: groups.map((g) => g.name).join(' + '),
    fee_paise: groups.reduce((sum, g) => sum + g.fee_paise, 0),
    is_default: false,
    groups,
  }
}

/** A weighed line keeps 1 in its integer quantity; the real measure is measured_quantity or total / rate. */
export function currentQuantity(line) {
  if (CONTINUOUS_UNITS.has((line.unit || '').toLowerCase())) {
    if (line.measured_quantity != null) return Number(line.measured_quantity)
    if (line.total_paise != null && line.rate_paise > 0) return line.total_paise / line.rate_paise
  }
  return line.confirmed_quantity ?? line.estimated_quantity ?? 0
}

/**
 * Prices a bill that lists everything on the order, sorted into speed groups. Lines carrying
 * `fromOrderLineId` came from the order: the first one updates that order line, further ones
 * (the same clothes split over groups) are added next to it. Order lines nobody refers to were
 * taken off. `lineChanges` starts with one entry per bill line, in the order they were sent.
 */
export function computeFullBill({ orderRow, lines, billLines, speeds }) {
  const feeBreakdown = typeof orderRow.fee_breakdown === 'string' ? JSON.parse(orderRow.fee_breakdown) : (orderRow.fee_breakdown || {})
  const previousSubtotalPaise = feeBreakdown.subtotal_paise ?? orderRow.estimated_amount_paise ?? 0
  const byId = new Map(lines.map((l) => [l.id, l]))
  const parts = new Map()
  for (const b of billLines) if (b.fromOrderLineId) parts.set(b.fromOrderLineId, (parts.get(b.fromOrderLineId) || 0) + 1)

  const billed = new Map()
  const seen = new Set()
  let proposedSubtotalPaise = 0
  const lineChanges = billLines.map((b) => {
    const origin = b.fromOrderLineId ? byId.get(b.fromOrderLineId) : null
    const first = !!origin && !seen.has(origin.id)
    if (first) seen.add(origin.id)
    const before = origin ? currentQuantity(origin) : 0
    // The app shows weights rounded; an untouched weight keeps its exact price.
    const quantity = origin && parts.get(origin.id) === 1 && Math.abs(before - b.quantity) < 0.005 ? before : b.quantity
    if (origin) billed.set(origin.id, (billed.get(origin.id) || 0) + quantity)
    const totalPaise = Math.round(b.ratePaise * quantity)
    proposedSubtotalPaise += totalPaise
    return {
      order_line_id: first ? origin.id : null,
      from_order_line_id: origin?.id ?? null,
      previous_garment_type_id: first ? origin.garment_type_id : null,
      proposed_garment_type_id: b.garmentTypeId,
      previous_name: first ? origin.name : null,
      proposed_name: b.name,
      previous_unit: first ? origin.unit : null,
      proposed_unit: b.unit,
      previous_rate_paise: first ? origin.rate_paise ?? 0 : 0,
      proposed_rate_paise: b.ratePaise,
      previous_quantity: first ? before : 0,
      proposed_quantity: quantity,
      previous_total_paise: first ? Math.round((origin.rate_paise || 0) * before) : 0,
      proposed_total_paise: totalPaise,
      is_weight_adjustment: CONTINUOUS_UNITS.has((b.unit || '').toLowerCase()),
      is_reclassified: false,
      is_new: !first,
      base_rate_paise: b.baseRatePaise,
      image_url: b.imageUrl ?? null,
      service_speed_id: b.serviceSpeedId,
      service_speed_name: b.serviceSpeedName,
      speed_surcharge_bps: 0,
      is_express: b.isExpress,
      garments: b.garments,
      note: b.note,
    }
  })

  let itemsChanged = billLines.some((b) => !b.fromOrderLineId)
  for (const line of lines) {
    const before = currentQuantity(line)
    if (seen.has(line.id)) {
      if (Math.abs(before - billed.get(line.id)) >= 0.005) itemsChanged = true
      continue
    }
    if (before === 0) continue
    itemsChanged = true
    lineChanges.push({
      order_line_id: line.id,
      previous_garment_type_id: line.garment_type_id, proposed_garment_type_id: line.garment_type_id,
      previous_name: line.name, proposed_name: line.name,
      previous_unit: line.unit, proposed_unit: line.unit,
      previous_rate_paise: line.rate_paise ?? 0, proposed_rate_paise: line.rate_paise ?? 0,
      previous_quantity: before, proposed_quantity: 0,
      previous_total_paise: Math.round((line.rate_paise || 0) * before), proposed_total_paise: 0,
      is_weight_adjustment: CONTINUOUS_UNITS.has((line.unit || '').toLowerCase()),
      is_reclassified: false, is_new: false, is_removed: true,
      image_url: line.image_url ?? null,
    })
  }

  const expressType = expressChoiceFromLines(billLines, speeds, lineChanges.slice(0, billLines.length).map((c) => c.proposed_total_paise))
  const choice = itemsChanged || lines.length === 0 ? expressType : { ...expressType, keeps_booked_discount: true }
  const billedBreakdown = applyExpressChoice(feeBreakdown, choice)
  const { taxPaise, discountPaise } = billedTaxAndDiscount(billedBreakdown)
  return {
    previousSubtotalPaise,
    proposedSubtotalPaise,
    previousPayableAmountPaise: orderRow.payable_amount_paise ?? 0,
    proposedPayableAmountPaise: proposedSubtotalPaise
      + (feeBreakdown.delivery_fee_paise ?? 2900) + (feeBreakdown.platform_fee_paise ?? 500)
      + billedExpressFeePaise(billedBreakdown) + taxPaise - discountPaise,
    previousWeightKg: null,
    proposedWeightKg: null,
    newFeeBreakdown: { ...billedBreakdown, subtotal_paise: proposedSubtotalPaise, original_subtotal_paise: previousSubtotalPaise },
    lineChanges,
    expressChoice: choice,
    itemsChanged,
  }
}

/**
 * @param {object} params
 * @param {object} params.orderRow - { fee_breakdown, estimated_amount_paise, payable_amount_paise }
 * @param {Array}  params.lines - order_lines rows: { id, garment_type_id, name, unit, rate_paise, estimated_quantity, confirmed_quantity }
 * @param {Array}  [params.confirmedLines] - [{ order_line_id, confirmed_quantity }] — whole-number counts, piece lines only.
 * @param {number} [params.confirmedWeightKg] - exact decimal measurement (kg or sq ft) for this order's continuous-unit line.
 * @param {Map<string, {garmentTypeId: string, name: string, unit: string, ratePaise: number}>} [params.reclassifications] - keyed by order_line_id
 * @param {Array<{garmentTypeId: string, name: string, unit: string, ratePaise: number, quantity: number}>} [params.newLines] - brand-new services to add
 * @returns {{
 *   previousSubtotalPaise: number, proposedSubtotalPaise: number,
 *   previousPayableAmountPaise: number, proposedPayableAmountPaise: number,
 *   previousWeightKg: number|null, proposedWeightKg: number|null,
 *   newFeeBreakdown: object, lineChanges: Array
 * }}
 */
export function computeRecalculatedTotals({ orderRow, lines, confirmedLines, confirmedWeightKg, reclassifications, newLines, expressType }) {
  const hasNewLines = Array.isArray(newLines) && newLines.length > 0
  if ((!confirmedLines || confirmedLines.length === 0) && confirmedWeightKg == null && (!reclassifications || reclassifications.size === 0) && !hasNewLines) {
    throw { statusCode: 400, message: 'Either confirmed_lines, confirmed_weight_kg, a reclassification, or a new line is required', code: 'INVALID_INPUT' }
  }

  const feeBreakdown = typeof orderRow.fee_breakdown === 'string'
    ? JSON.parse(orderRow.fee_breakdown)
    : (orderRow.fee_breakdown || {})
  const previousSubtotalPaise = feeBreakdown.subtotal_paise ?? orderRow.estimated_amount_paise ?? 0
  const previousPayableAmountPaise = orderRow.payable_amount_paise ?? 0

  // A reclassify-only line entry may omit confirmed_quantity entirely (the
  // vendor is only changing the service, not the count) — only map entries
  // that actually specify a quantity, so `.has()` below doesn't report a
  // change for a line whose quantity was never touched.
  const confirmedByLineId = new Map(
    (confirmedLines || [])
      .filter(c => typeof c.confirmed_quantity === 'number')
      .map(c => [c.order_line_id, c.confirmed_quantity])
  )

  // A weight/area correction targets exactly one continuous-unit line — the
  // one with the largest existing value (estimated_quantity * rate_paise),
  // so a multi-continuous-unit-service order picks its dominant line rather
  // than an arbitrary match.
  let weightTargetLineId = null
  let previousWeightKg = null
  let proposedWeightKg = null
  if (confirmedWeightKg != null) {
    const continuousLines = lines.filter(l => CONTINUOUS_UNITS.has((l.unit || '').toLowerCase()))
    if (continuousLines.length > 0) {
      const target = continuousLines.reduce((best, l) => {
        const value = (l.estimated_quantity || 0) * (l.rate_paise || 0)
        const bestValue = (best.estimated_quantity || 0) * (best.rate_paise || 0)
        return value > bestValue ? l : best
      }, continuousLines[0])
      weightTargetLineId = target.id
      previousWeightKg = target.confirmed_quantity ?? target.estimated_quantity ?? null
      proposedWeightKg = confirmedWeightKg
    }
  }

  const lineChanges = []
  let proposedSubtotalPaise = 0

  for (const line of lines) {
    const previousQuantity = line.confirmed_quantity ?? line.estimated_quantity ?? 0
    const previousTotalPaise = Math.round((line.rate_paise || 0) * previousQuantity)
    const isWeightAdjustment = line.id === weightTargetLineId
    let proposedQuantity = previousQuantity

    if (confirmedByLineId.has(line.id)) {
      proposedQuantity = confirmedByLineId.get(line.id)
    } else if (isWeightAdjustment) {
      proposedQuantity = confirmedWeightKg
    }

    const reclass = reclassifications?.get(line.id)
    const isReclassified = !!reclass
    const proposedGarmentTypeId = reclass?.garmentTypeId ?? line.garment_type_id
    const proposedName = reclass?.name ?? line.name
    const proposedUnit = reclass?.unit ?? line.unit
    const proposedRatePaise = reclass?.ratePaise ?? line.rate_paise ?? 0

    const proposedTotalPaise = Math.round(proposedRatePaise * proposedQuantity)
    proposedSubtotalPaise += proposedTotalPaise

    if (proposedQuantity !== previousQuantity || isReclassified) {
      lineChanges.push({
        order_line_id: line.id,
        previous_garment_type_id: line.garment_type_id,
        proposed_garment_type_id: proposedGarmentTypeId,
        previous_name: line.name,
        proposed_name: proposedName,
        previous_unit: line.unit,
        proposed_unit: proposedUnit,
        previous_rate_paise: line.rate_paise ?? 0,
        proposed_rate_paise: proposedRatePaise,
        previous_quantity: previousQuantity,
        proposed_quantity: proposedQuantity,
        previous_total_paise: previousTotalPaise,
        proposed_total_paise: proposedTotalPaise,
        is_weight_adjustment: isWeightAdjustment,
        is_reclassified: isReclassified,
        is_new: false,
      })
    }
  }

  for (const newLine of (newLines || [])) {
    const proposedTotalPaise = Math.round((newLine.ratePaise || 0) * newLine.quantity)
    proposedSubtotalPaise += proposedTotalPaise
    lineChanges.push({
      order_line_id: null,
      previous_garment_type_id: null,
      proposed_garment_type_id: newLine.garmentTypeId,
      previous_name: null,
      proposed_name: newLine.name,
      previous_unit: null,
      proposed_unit: newLine.unit,
      previous_rate_paise: 0,
      proposed_rate_paise: newLine.ratePaise || 0,
      previous_quantity: 0,
      proposed_quantity: newLine.quantity,
      previous_total_paise: 0,
      proposed_total_paise: proposedTotalPaise,
      // A new line can itself be continuous-unit (e.g. moved to a different
      // kg-priced service) — same INTEGER-column sentinel treatment as an
      // existing line's weight adjustment applies on insert.
      is_weight_adjustment: CONTINUOUS_UNITS.has((newLine.unit || '').toLowerCase()),
      is_reclassified: false,
      is_new: true,
      ...(newLine.baseRatePaise !== undefined && {
        base_rate_paise: newLine.baseRatePaise,
        image_url: newLine.imageUrl ?? null,
        service_speed_id: newLine.serviceSpeedId,
        service_speed_name: newLine.serviceSpeedName,
        speed_surcharge_bps: newLine.speedSurchargeBps,
        garments: newLine.garments,
        note: newLine.note,
      }),
    })
  }

  const deliveryFeePaise = feeBreakdown.delivery_fee_paise ?? 2900
  const platformFeePaise = feeBreakdown.platform_fee_paise ?? 500
  // A chosen express type (Super Express ₹120, …) is part of the final bill.
  // A percentage follows the items: price it again on the new subtotal.
  const current = feeBreakdown.express_type
  const base = expressType ?? (current?.percent_bps != null && !current.groups ? current : null)
  const choice = base && !base.is_default && base.percent_bps != null && !base.groups
    ? { ...base, fee_paise: Math.round((proposedSubtotalPaise * base.percent_bps) / 10000) }
    : base
  const billedBreakdown = applyExpressChoice(feeBreakdown, choice)
  const expressTypeFeePaise = billedExpressFeePaise(billedBreakdown)
  const proposedPayableAmountPaise = proposedSubtotalPaise + deliveryFeePaise + platformFeePaise + expressTypeFeePaise

  const newFeeBreakdown = {
    ...billedBreakdown,
    subtotal_paise: proposedSubtotalPaise,
    original_subtotal_paise: previousSubtotalPaise,
  }

  return {
    previousSubtotalPaise,
    proposedSubtotalPaise,
    previousPayableAmountPaise,
    proposedPayableAmountPaise,
    previousWeightKg,
    proposedWeightKg,
    newFeeBreakdown,
    lineChanges,
    expressChoice: choice ?? null,
  }
}

/**
 * Writes a `computeRecalculatedTotals` result to `order_lines`/`orders`.
 * `confirmed_quantity`/`quantity` are INTEGER columns, so a weight/area
 * -adjusted line (fractional kg or sq ft) can't store the real measurement
 * there — it's recorded as the sentinel `confirmed_quantity=1`, `quantity`
 * left untouched, with `total_paise` carrying the real computed money value
 * (`rate_paise * decimal_quantity`, exact — never rounded to a whole unit).
 * The actual fractional measurement lives in
 * `order_reconciliations.proposed_weight_kg`, and the exact amount lets
 * both apps derive the true decimal quantity for display
 * (`total_paise / rate_paise`) without needing it in `order_lines` at all.
 * A piece-adjusted line stores its real integer count in both columns.
 *
 * @param {import('pg').PoolClient} client
 * @param {string} orderId
 * @param {ReturnType<typeof computeRecalculatedTotals>} computed
 */
export async function applyRecalculatedTotals(client, orderId, computed) {
  for (const change of computed.lineChanges) {
    if (change.is_new) {
      // Continuous-unit (kg/sqft) new lines hit the same INTEGER-column
      // problem as an existing line's weight adjustment — quantity columns
      // get the sentinel `1`, with the real decimal value only recoverable
      // via total_paise/rate_paise (same convention as order_reconciliations
      // .proposed_weight_kg for existing lines).
      // Each of rate_paise/total_paise is passed twice (once plain, once
      // cast to numeric) rather than reused by placeholder number — same
      // 42P08 "indeterminate_datatype" trap as the weight-adjustment branch
      // below, just easier to miss inside a longer column list.
      const storedQuantity = change.is_weight_adjustment ? 1 : change.proposed_quantity
      await client.query(
        `INSERT INTO order_lines (
           order_id, garment_type_id, name, unit, rate_paise,
           estimated_quantity, confirmed_quantity, quantity, price, total_paise, total
         ) VALUES ($1, $2, $3, $4, $5, $6, $6, $6, ($7::numeric / 100), $8, ($9::numeric / 100))`,
        [
          orderId, change.proposed_garment_type_id, change.proposed_name, change.proposed_unit,
          change.proposed_rate_paise, storedQuantity, change.proposed_rate_paise,
          change.proposed_total_paise, change.proposed_total_paise,
        ]
      )
    } else if (change.is_weight_adjustment) {
      // $1 is passed twice (once plain, once cast to numeric) rather than
      // reused by placeholder number — reusing $1 in both a plain-integer
      // context and an explicit ::numeric cast leaves Postgres unable to
      // settle on one type for it, throwing 42P08 "indeterminate_datatype".
      await client.query(
        `UPDATE order_lines
         SET confirmed_quantity = 1, total_paise = $1, total = ($2::numeric / 100)
         WHERE id = $3`,
        [change.proposed_total_paise, change.proposed_total_paise, change.order_line_id]
      )
    } else {
      await client.query(
        `UPDATE order_lines
         SET confirmed_quantity = $1, quantity = $1, total_paise = $2, total = ($3::numeric / 100)
         WHERE id = $4`,
        [change.proposed_quantity, change.proposed_total_paise, change.proposed_total_paise, change.order_line_id]
      )
    }
  }

  await client.query(
    `UPDATE orders
     SET estimated_amount_paise = $1, payable_amount_paise = $2,
         subtotal = ($3::numeric / 100), total_amount = ($4::numeric / 100),
         fee_breakdown = $5, updated_at = NOW()
     WHERE id = $6`,
    [
      computed.proposedSubtotalPaise, computed.proposedPayableAmountPaise,
      computed.proposedSubtotalPaise, computed.proposedPayableAmountPaise,
      JSON.stringify(computed.newFeeBreakdown), orderId,
    ]
  )
}
