import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import sharp from 'sharp'

import { env } from '../config/env.js'

/**
 * Local image storage (STORAGE_DRIVER=local).
 *
 * Every uploaded image (catalogue art, rider / vendor proof photos, avatars) is auto-rotated, resized and
 * compressed to WebP, then written under MEDIA_DIR in a folder named after the upload surface:
 *
 *   <MEDIA_DIR>/<folder>/<id>.webp          main image (max 1200px, or a square for avatars)
 *   <MEDIA_DIR>/<folder>/thumb/<id>.webp    thumbnail (max 320px)
 *
 * nginx serves MEDIA_DIR read-only at MEDIA_PUBLIC_URL, so Node never serves image bytes. The returned
 * `publicId` is "local/<folder>/<id>" - the "local/" prefix is how deleteLocalImage recognises its own files.
 *
 * Speed: the upload is decoded ONCE (JPEG shrink-on-load makes big phone photos cheap), the thumbnail is made
 * from the already-small main image, and sharp is limited to a few threads so a burst of uploads cannot starve
 * the API on a small server.
 */

sharp.concurrency(2)

const MAIN_MAX_PX = 1200
const THUMB_MAX_PX = 320
const MAX_FOLDER_SEGMENTS = 5
export const LOCAL_PREFIX = 'local/'

/** Folder prefixes the clients still send from the Cloudinary days; they are not part of the local path. */
function legacyPrefixes() {
  return [...new Set(['laundry-app', 'lndry-app', env.CLOUDINARY_FOLDER].filter(Boolean))]
}

/** Reduce a caller-supplied folder to safe path segments (no traversal, no odd characters). */
export function sanitizeFolder(folder) {
  let segments = `${folder || ''}`
    .split('/')
    .map((s) => s.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(Boolean)
  if (segments.length > 1 && legacyPrefixes().includes(segments[0])) segments = segments.slice(1)
  segments = segments.slice(0, MAX_FOLDER_SEGMENTS)
  return segments.length ? segments.join('/') : 'uploads'
}

export function publicUrlFor(relPath) {
  return `${env.MEDIA_PUBLIC_URL.replace(/\/+$/, '')}/${relPath}`
}

async function readStream(stream, maxBytes) {
  const chunks = []
  let total = 0
  for await (const chunk of stream) {
    total += chunk.length
    if (total > maxBytes) throw Object.assign(new Error('Image is too large'), { statusCode: 413 })
    chunks.push(chunk)
  }
  if (total === 0) throw Object.assign(new Error('Empty file'), { statusCode: 400 })
  return Buffer.concat(chunks)
}

/**
 * @param {import('node:stream').Readable} fileStream
 * @param {{ folder?: string, square?: number }} [options] `square`: crop to a square of this many px (avatars)
 */
export async function saveLocalImage(fileStream, { folder, square } = {}) {
  const safeFolder = sanitizeFolder(folder)
  const input = await readStream(fileStream, env.MAX_FILE_SIZE)

  let pipeline = sharp(input, { failOn: 'error', limitInputPixels: 100_000_000 }).rotate()
  pipeline = square
    ? pipeline.resize(square, square, { fit: 'cover', position: 'attention' })
    : pipeline.resize(MAIN_MAX_PX, MAIN_MAX_PX, { fit: 'inside', withoutEnlargement: true })
  let main
  try {
    main = await pipeline.webp({ quality: 80, effort: 3 }).toBuffer({ resolveWithObject: true })
  } catch (err) {
    throw Object.assign(new Error('Not a valid image'), { statusCode: 400, cause: err })
  }
  const thumb = await sharp(main.data)
    .resize(THUMB_MAX_PX, THUMB_MAX_PX, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 75, effort: 3 })
    .toBuffer()

  const id = crypto.randomUUID()
  const dir = path.join(env.MEDIA_DIR, safeFolder)
  await fs.mkdir(path.join(dir, 'thumb'), { recursive: true })
  await Promise.all([
    fs.writeFile(path.join(dir, `${id}.webp`), main.data),
    fs.writeFile(path.join(dir, 'thumb', `${id}.webp`), thumb),
  ])

  const url = publicUrlFor(`${safeFolder}/${id}.webp`)
  const thumbUrl = publicUrlFor(`${safeFolder}/thumb/${id}.webp`)
  return {
    url,
    originalUrl: url,
    publicId: `${LOCAL_PREFIX}${safeFolder}/${id}`,
    width: main.info.width,
    height: main.info.height,
    format: 'webp',
    bytes: main.data.length,
    variants: { thumb: thumbUrl, card: url, detail: url },
  }
}

export function isLocalPublicId(publicId) {
  return typeof publicId === 'string' && publicId.startsWith(LOCAL_PREFIX)
}

/** If `url` is one of our own /media URLs, the "local/<folder>/<id>" publicId it was saved under; otherwise null. */
export function localPublicIdFromUrl(url) {
  const base = `${env.MEDIA_PUBLIC_URL.replace(/\/+$/, '')}/`
  if (typeof url !== 'string' || !url.startsWith(base) || !url.endsWith('.webp')) return null
  const rel = url.slice(base.length, -'.webp'.length)
  return rel.includes('/thumb/') || rel.startsWith('thumb/') ? null : `${LOCAL_PREFIX}${rel}`
}

/** Deletes the main + thumb files for a "local/<folder>/<id>" publicId. Never leaves MEDIA_DIR. */
export async function deleteLocalImage(publicId) {
  const rel = publicId.slice(LOCAL_PREFIX.length)
  const folder = path.posix.dirname(rel)
  const id = path.posix.basename(rel)
  if (!/^[0-9a-f-]{36}$/i.test(id) || folder.split('/').some((s) => s === '..' || s === '.' || s === '')) {
    return { success: false }
  }
  const root = path.resolve(env.MEDIA_DIR)
  let removed = false
  for (const file of [path.join(root, folder, `${id}.webp`), path.join(root, folder, 'thumb', `${id}.webp`)]) {
    if (!file.startsWith(root + path.sep)) continue
    try {
      await fs.unlink(file)
      removed = true
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
  }
  return { success: removed }
}
