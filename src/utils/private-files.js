import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import sharp from 'sharp'

import { env } from '../config/env.js'
import { logger } from '../config/logger.js'
import { decryptBuffer, encryptBuffer } from './field-crypto.js'

/**
 * Private documents (KYC and captain papers).
 *
 * Files live outside the public media folder, are accepted by content (JPEG, PNG, WebP, PDF), are
 * encrypted on disk when DATA_ENCRYPTION_KEY is set, and are only ever served by authenticated routes.
 * The database stores "private://documents/<name>".
 */

export const PRIVATE_PREFIX = 'private://documents/'
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9]{1,8})?$/

export const KYC_DOCUMENT_TYPES = Object.freeze([
  'owner_identity',
  'shop_photo',
  'service_list',
  'registration_document',
  'gst_certificate',
  'pan_card',
  'bank_proof',
  'shop_license',
])

/** Matches the CHECK constraint on rider_documents.doc_type. */
export const CAPTAIN_DOCUMENT_TYPES = Object.freeze(['aadhaar', 'license', 'vehicle_rc', 'pan', 'photo', 'bank_proof'])

function fail(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code })
}

export function documentsDir() {
  return path.resolve(env.DOCUMENTS_DIR || path.join(process.cwd(), 'storage', 'documents'))
}

export function isPrivateUrl(url) {
  return typeof url === 'string' && url.startsWith(PRIVATE_PREFIX)
}

/** Absolute path for a stored "private://documents/<name>" value, or null if it is not a safe name. */
export function privatePathFor(fileUrl) {
  if (typeof fileUrl !== 'string') return null
  const name = path.basename(fileUrl)
  return SAFE_NAME.test(name) ? path.join(documentsDir(), name) : null
}

/** File type from the first bytes, or null. */
export function sniffType(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', contentType: 'image/jpeg' }
  }
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { ext: 'png', contentType: 'image/png' }
  }
  if (buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') {
    return { ext: 'webp', contentType: 'image/webp' }
  }
  if (buffer.length >= 5 && buffer.toString('latin1', 0, 5) === '%PDF-') {
    return { ext: 'pdf', contentType: 'application/pdf' }
  }
  return null
}

/** Reads an upload stream fully, refusing oversized, truncated and empty files. */
export async function readUpload(stream, maxBytes = env.MAX_FILE_SIZE) {
  const chunks = []
  let total = 0
  let tooLarge = false
  for await (const chunk of stream) {
    total += chunk.length
    // Keep draining so the multipart request finishes and the client gets the error response.
    if (total > maxBytes) tooLarge = true
    else chunks.push(chunk)
  }
  if (tooLarge || stream.truncated) throw fail(413, 'FILE_TOO_LARGE', 'File is too large')
  if (total === 0) throw fail(400, 'INVALID_FILE', 'Empty file')
  return Buffer.concat(chunks)
}

/** Writes through a temporary file so a partial file never sits at the final path. */
export async function writeFileAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`
  try {
    await fs.writeFile(tmp, data, { mode: 0o600 })
    await fs.rename(tmp, filePath)
  } catch (err) {
    await fs.rm(tmp, { force: true })
    throw err
  }
}

/** Validates a file by content and returns the bytes to keep (images re-encoded, metadata dropped). */
export async function normaliseDocument(buffer) {
  const type = sniffType(buffer)
  if (!type) throw fail(400, 'INVALID_FILE_TYPE', 'Upload a JPEG, PNG, WebP or PDF file')
  if (type.ext === 'pdf') return { data: buffer, ...type }
  try {
    const format = type.ext === 'jpg' ? 'jpeg' : type.ext
    const data = await sharp(buffer, { failOn: 'error', limitInputPixels: 100_000_000 })
      .rotate()
      .toFormat(format, format === 'png' ? {} : { quality: 90 })
      .toBuffer()
    return { data, ...type }
  } catch {
    throw fail(400, 'INVALID_FILE_TYPE', 'This image file is damaged or not supported')
  }
}

/**
 * Stores an uploaded stream privately.
 * @returns {Promise<string>} the "private://documents/<name>" value to save in the database
 */
export async function savePrivateDocument(stream, { prefix = '' } = {}) {
  const { data, ext } = await normaliseDocument(await readUpload(stream))
  const name = `${prefix}${crypto.randomUUID()}.${ext}`
  await writeFileAtomic(path.join(documentsDir(), name), encryptBuffer(data))
  return `${PRIVATE_PREFIX}${name}`
}

/** @returns {Promise<{ buffer: Buffer, contentType: string }>} decrypted bytes and type */
export async function readPrivateDocument(fileUrl) {
  const filePath = privatePathFor(fileUrl)
  if (!filePath) throw fail(404, 'NOT_FOUND', 'Document file not found')
  let raw
  try {
    raw = await fs.readFile(filePath)
  } catch (err) {
    if (err.code === 'ENOENT') throw fail(404, 'NOT_FOUND', 'Document file not found')
    throw err
  }
  const buffer = decryptBuffer(raw)
  return { buffer, contentType: sniffType(buffer)?.contentType || 'application/octet-stream' }
}

/** Deletes the file behind a private value. Never throws; other values are ignored. */
export async function removePrivateDocument(fileUrl) {
  if (!isPrivateUrl(fileUrl)) return false
  const filePath = privatePathFor(fileUrl)
  if (!filePath) return false
  try {
    await fs.unlink(filePath)
    return true
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn({ err: err.message }, 'Could not delete a private document file')
    return false
  }
}

/** Sends a private file: never cached, never sniffed, usable as an image by the dashboard on a sibling host. */
export function sendPrivateFile(reply, { buffer, contentType }) {
  return reply
    .code(200)
    .header('Content-Type', contentType)
    .header('Cache-Control', 'private, no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .header('Cross-Origin-Resource-Policy', 'same-site')
    .send(buffer)
}

/** Absolute address of the authenticated route that serves a private document. */
export function privateRouteUrl(routePath) {
  const base = env.PUBLIC_API_URL || new URL(env.MEDIA_PUBLIC_URL).origin
  return `${base.replace(/\/+$/, '')}${routePath}`
}
