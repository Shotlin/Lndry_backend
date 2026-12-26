const squash = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

/** Trimmed text of [min, max] characters, or a 400 that names the field. */
export function cleanName(value, label, { min = 2, max = 80 } = {}) {
  const name = squash(value)
  if (name.length < min || name.length > max) {
    throw { statusCode: 400, message: `${label} must be ${min} to ${max} characters`, code: 'VALIDATION_ERROR' }
  }
  return name
}

/**
 * The name customers and invoices see: "Shirt (Steam Iron)". The service is left out where it is
 * already said, by the garment itself or by a "… Dry Cleaning" category.
 */
export function itemName(garment, serviceName, categoryName) {
  const service = squash(serviceName)
  if (!service || garment.toLowerCase().includes(service.toLowerCase())) return garment
  const dryClean = /dry clean/i
  if (dryClean.test(service) && dryClean.test(categoryName || '')) return garment
  return `${garment} (${service})`
}
