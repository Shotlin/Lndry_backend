/**
 * Encrypts personal data that was saved before DATA_ENCRYPTION_KEY existed.
 *
 *   node scripts/encrypt-existing-data.js             dry run: counts only, changes nothing (default)
 *   node scripts/encrypt-existing-data.js --apply     encrypt
 *   node scripts/encrypt-existing-data.js --decrypt   rollback: back to plain text and public captain images
 *
 * Safe to run again and while the API is running. Prints counts, never values.
 * Back up the database and the documents and media folders first.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import sharp from 'sharp'

import { env } from '../src/config/env.js'
import { closePool, pool } from '../src/config/database.js'
import {
  decryptBuffer, decryptField, encryptBuffer, encryptField, hasDataKey, isEncrypted, isEncryptedBuffer,
} from '../src/utils/field-crypto.js'
import { LOCAL_PREFIX, deleteLocalImage, localPublicIdFromUrl, publicUrlFor, sanitizeFolder } from '../src/utils/local-image-storage.js'
import { PRIVATE_PREFIX, documentsDir, isPrivateUrl, privatePathFor, writeFileAtomic } from '../src/utils/private-files.js'

const BATCH = 200
const MOVED = 'captain-moved-'
const COLUMNS = [
  ['vendors', ['bank_account_number', 'bank_ifsc', 'bank_holder_name', 'pan_number']],
  ['vendor_applications', ['bank_account_number', 'bank_ifsc', 'bank_holder_name', 'pan_number']],
  ['rider_profiles', ['bank_account_number', 'bank_ifsc']],
  ['users', ['totp_secret']],
]

/** Walks a table in id order, in batches. */
async function eachRow(db, sql, handle) {
  let after = '00000000-0000-0000-0000-000000000000'
  for (;;) {
    const { rows } = await db.query(sql, [after, BATCH])
    if (rows.length === 0) return
    for (const row of rows) await handle(row)
    after = rows[rows.length - 1].id
  }
}

async function convertColumns(db, mode, report) {
  for (const [table, columns] of COLUMNS) {
    for (const column of columns) {
      const count = { changed: 0, unreadable: 0 }
      await eachRow(db, `SELECT id, ${column} AS value FROM ${table}
                          WHERE id > $1 AND ${column} IS NOT NULL AND BTRIM(${column}) <> '' ORDER BY id LIMIT $2`, async ({ id, value }) => {
        const encrypted = isEncrypted(value)
        if (mode === 'decrypt' ? !encrypted : encrypted) return
        const next = mode === 'decrypt' ? decryptField(value) : mode === 'apply' ? encryptField(value) : value
        if (next === null) { count.unreadable += 1; return }
        if (mode !== 'dry-run') {
          // Only if nobody changed the value in the meantime.
          const { rowCount } = await db.query(`UPDATE ${table} SET ${column} = $1 WHERE id = $2 AND ${column} = $3`, [next, id, value])
          if (rowCount === 0) return
        }
        count.changed += 1
      })
      report[`${table}.${column}`] = count.changed
      if (count.unreadable) report[`${table}.${column}.unreadable`] = count.unreadable
    }
  }
}

async function convertFiles(db, mode, report) {
  const count = { changed: 0, missing: 0, unreadable: 0 }
  const sql = (table, column) => `SELECT id, ${column} AS url FROM ${table} WHERE id > $1 AND ${column} LIKE '${PRIVATE_PREFIX}%' ORDER BY id LIMIT $2`
  for (const [table, column] of [['vendor_documents', 'file_url'], ['rider_documents', 'doc_url']]) {
    await eachRow(db, sql(table, column), async ({ url }) => {
      const filePath = privatePathFor(url)
      let raw
      try {
        raw = await fs.readFile(filePath)
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
        count.missing += 1
        return
      }
      const encrypted = isEncryptedBuffer(raw)
      if (mode === 'decrypt' ? !encrypted : encrypted) return
      if (mode === 'apply') {
        const sealed = encryptBuffer(raw)
        if (!decryptBuffer(sealed).equals(raw)) throw new Error('Encrypted copy does not match the original')
        await writeFileAtomic(filePath, sealed)
      } else if (mode === 'decrypt') {
        try {
          await writeFileAtomic(filePath, decryptBuffer(raw))
        } catch {
          count.unreadable += 1
          return
        }
      }
      count.changed += 1
    })
  }
  report['documents.files'] = count.changed
  if (count.missing) report['documents.files.missing'] = count.missing
  if (count.unreadable) report['documents.files.unreadable'] = count.unreadable
}

/** Captain images belong in private storage: moves in any that still have a media address. */
async function moveCaptainImagesIn(db, mode, report) {
  let moved = 0
  let elsewhere = 0
  await eachRow(db, `SELECT id, doc_url FROM rider_documents WHERE id > $1 AND doc_url NOT LIKE '${PRIVATE_PREFIX}%' ORDER BY id LIMIT $2`, async (doc) => {
    const publicId = localPublicIdFromUrl(doc.doc_url)
    if (!publicId) { elsewhere += 1; return }
    const rel = publicId.slice(LOCAL_PREFIX.length)
    const root = path.resolve(env.MEDIA_DIR)
    const source = path.resolve(root, `${rel}.webp`)
    if (!source.startsWith(root + path.sep)) { elsewhere += 1; return }
    let data
    try {
      data = await fs.readFile(source)
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
      elsewhere += 1
      return
    }
    if (mode === 'apply') {
      const name = `${MOVED}${path.basename(rel)}.webp`
      await writeFileAtomic(path.join(documentsDir(), name), encryptBuffer(data))
      const { rowCount } = await db.query('UPDATE rider_documents SET doc_url = $1 WHERE id = $2 AND doc_url = $3', [`${PRIVATE_PREFIX}${name}`, doc.id, doc.doc_url])
      if (rowCount === 0) return
      // The public copy is deleted only after the record points at the private one.
      await deleteLocalImage(publicId)
    }
    moved += 1
  })
  report['captain_images.moved_to_private'] = moved
  if (elsewhere) report['captain_images.left_as_is'] = elsewhere
}

/** Rollback: the previous release can only show public image links. */
async function moveCaptainImagesOut(db, report) {
  let moved = 0
  let left = 0
  await eachRow(db, `SELECT id, rider_id, doc_url FROM rider_documents WHERE id > $1 AND doc_url LIKE '${PRIVATE_PREFIX}%' ORDER BY id LIMIT $2`, async (doc) => {
    if (!isPrivateUrl(doc.doc_url) || env.STORAGE_DRIVER !== 'local') { left += 1; return }
    let image
    try {
      image = sharp(decryptBuffer(await fs.readFile(privatePathFor(doc.doc_url))))
      await image.metadata()
    } catch {
      left += 1 // PDF, missing or unreadable
      return
    }
    const id = path.basename(doc.doc_url).replace(MOVED, '').replace(/^captain-/, '').replace(/\.\w+$/, '')
    const folder = sanitizeFolder(`laundry-app/riders/${doc.rider_id}/documents`)
    const dir = path.join(env.MEDIA_DIR, folder)
    await fs.mkdir(path.join(dir, 'thumb'), { recursive: true })
    await fs.writeFile(path.join(dir, `${id}.webp`), await image.clone().webp({ quality: 85 }).toBuffer())
    await fs.writeFile(path.join(dir, 'thumb', `${id}.webp`), await image.clone().resize(320, 320, { fit: 'inside' }).webp().toBuffer())
    const { rowCount } = await db.query('UPDATE rider_documents SET doc_url = $1 WHERE id = $2 AND doc_url = $3', [publicUrlFor(`${folder}/${id}.webp`), doc.id, doc.doc_url])
    if (rowCount === 0) return
    await fs.rm(privatePathFor(doc.doc_url), { force: true })
    moved += 1
  })
  report['captain_images.moved_to_public'] = moved
  if (left) report['captain_documents.still_private'] = left
}

/** @returns {Promise<Record<string, number>>} counts only */
export async function run(db, mode = 'dry-run') {
  if (mode !== 'dry-run' && !hasDataKey()) throw new Error('DATA_ENCRYPTION_KEY is not set')
  const report = {}
  await convertColumns(db, mode, report)
  if (mode === 'decrypt') {
    await moveCaptainImagesOut(db, report)
    await convertFiles(db, mode, report)
  } else {
    await moveCaptainImagesIn(db, mode, report)
    await convertFiles(db, mode, report)
  }
  return report
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2)
  const mode = args.includes('--apply') ? 'apply' : args.includes('--decrypt') ? 'decrypt' : 'dry-run'
  const db = pool
  console.log(`Mode: ${mode}\nDatabase: ${env.DB_NAME} on ${env.DB_HOST}\nDocuments: ${documentsDir()}\nMedia: ${env.MEDIA_DIR}`)
  try {
    console.table(await run(db, mode))
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
  } finally {
    await closePool()
  }
}
