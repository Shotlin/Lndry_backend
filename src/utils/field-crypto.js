import crypto from 'node:crypto'

import { env } from '../config/env.js'
import { logger } from '../config/logger.js'

/**
 * Encryption of personal data at rest (bank details, PAN, authenticator secrets, KYC files).
 *
 * AES-256-GCM with a 16-byte authentication tag. Text format: "enc1:<iv>:<tag>:<ciphertext>" (base64).
 *
 * Guarantees:
 *   - Without DATA_ENCRYPTION_KEY values are stored as given, so nothing unreadable is ever written.
 *   - Values saved before encryption was switched on are returned unchanged.
 *   - A value that cannot be decrypted (key missing or changed) reads as null, never as ciphertext.
 *
 * Keep the key safe and do not change it: encrypted data can only be read with the key that wrote it.
 */

const ALGORITHM = 'aes-256-gcm'
const PREFIX = 'enc1:'
const FORMAT = /^enc1:([A-Za-z0-9+/]{16}):([A-Za-z0-9+/]{22}==):([A-Za-z0-9+/]+={0,2})$/
const FILE_MAGIC = Buffer.from('LNDRYENC1')
const IV_BYTES = 12
const TAG_BYTES = 16

export const PII_FIELDS = Object.freeze(['bank_account_number', 'bank_ifsc', 'bank_holder_name', 'pan_number'])

function keyBytes() {
  return env.DATA_ENCRYPTION_KEY
    ? crypto.createHash('sha256').update(String(env.DATA_ENCRYPTION_KEY)).digest()
    : null
}

export function hasDataKey() {
  return Boolean(env.DATA_ENCRYPTION_KEY)
}

function seal(buffer, key) {
  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES })
  const data = Buffer.concat([cipher.update(buffer), cipher.final()])
  return { iv, tag: cipher.getAuthTag(), data }
}

function open(iv, tag, data, key) {
  if (tag.length !== TAG_BYTES || iv.length !== IV_BYTES) throw new Error('Invalid encrypted value')
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES })
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()])
}

/** True when the value has the stored-ciphertext shape. */
export function isEncrypted(value) {
  return typeof value === 'string' && FORMAT.test(value)
}

/** No-op for null, blank and already encrypted values, and when no key is configured. */
export function encryptField(value) {
  if (value === null || value === undefined) return value
  const text = String(value)
  const key = keyBytes()
  if (!key || text.trim() === '' || isEncrypted(text)) return value
  const { iv, tag, data } = seal(Buffer.from(text, 'utf8'), key)
  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${data.toString('base64')}`
}

/** Plain (old) values are returned unchanged; an unreadable encrypted value returns null. */
export function decryptField(value) {
  if (!isEncrypted(value)) return value
  const [, iv, tag, data] = value.match(FORMAT)
  try {
    const key = keyBytes()
    if (!key) throw new Error('DATA_ENCRYPTION_KEY is not set')
    return open(Buffer.from(iv, 'base64'), Buffer.from(tag, 'base64'), Buffer.from(data, 'base64'), key).toString('utf8')
  } catch (err) {
    logger.error({ err: err.message }, 'Could not decrypt a stored value. Check DATA_ENCRYPTION_KEY.')
    return null
  }
}

/** Copy of `data` with the personal-data fields that are present encrypted, ready to be written. */
export function encryptFields(data, fields = PII_FIELDS) {
  if (!data) return data
  const out = { ...data }
  for (const field of fields) if (out[field] !== undefined) out[field] = encryptField(out[field])
  return out
}

/** Copy of a database row with the personal-data fields that are present decrypted. */
export function decryptRow(row, fields = PII_FIELDS) {
  if (!row) return row
  const out = { ...row }
  for (const field of fields) if (out[field] !== undefined) out[field] = decryptField(out[field])
  return out
}

export function isEncryptedBuffer(buffer) {
  return buffer.length >= FILE_MAGIC.length + IV_BYTES + TAG_BYTES &&
    buffer.subarray(0, FILE_MAGIC.length).equals(FILE_MAGIC)
}

/** File layout: magic | iv | tag | ciphertext. Returns the input unchanged without a key. */
export function encryptBuffer(buffer) {
  const key = keyBytes()
  if (!key || isEncryptedBuffer(buffer)) return buffer
  const { iv, tag, data } = seal(buffer, key)
  return Buffer.concat([FILE_MAGIC, iv, tag, data])
}

/** Old unencrypted files are returned unchanged. Throws when an encrypted file cannot be read. */
export function decryptBuffer(buffer) {
  if (!isEncryptedBuffer(buffer)) return buffer
  const key = keyBytes()
  if (!key) throw new Error('DATA_ENCRYPTION_KEY is not set')
  const ivStart = FILE_MAGIC.length
  const tagStart = ivStart + IV_BYTES
  const dataStart = tagStart + TAG_BYTES
  return open(
    buffer.subarray(ivStart, tagStart),
    buffer.subarray(tagStart, dataStart),
    buffer.subarray(dataStart),
    key,
  )
}
