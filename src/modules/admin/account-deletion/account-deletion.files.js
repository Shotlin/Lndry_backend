/**
 * Removes the stored files of an erased account. Runs after the erasure has
 * committed; a file still used by any other row is left alone.
 */
import { query } from '../../../config/database.js'
import { logger } from '../../../config/logger.js'
import { isPrivateUrl, removePrivateDocument } from '../../../utils/private-files.js'
import { deleteLocalImage, isLocalPublicId, localPublicIdFromUrl } from '../../../utils/local-image-storage.js'

const STILL_USED_SQL = `
  SELECT 1 FROM users WHERE avatar_url = $1
  UNION ALL SELECT 1 FROM vendors WHERE logo_url = $1 OR banner_url = $1
  UNION ALL SELECT 1 FROM vendor_documents WHERE file_url = $1
  UNION ALL SELECT 1 FROM rider_documents WHERE doc_url = $1
  UNION ALL SELECT 1 FROM rider_profiles WHERE license_url = $1 OR aadhar_url = $1
  UNION ALL SELECT 1 FROM orders WHERE proof_photo_url = $1
  UNION ALL SELECT 1 FROM order_assignments WHERE proof_photo_url = $1
  UNION ALL SELECT 1 FROM order_pickup_photos WHERE photo_url = $1
  UNION ALL SELECT 1 FROM store_orders WHERE photo_path = $1
  UNION ALL SELECT 1 FROM service_categories WHERE image_url = $1
  UNION ALL SELECT 1 FROM banners WHERE image_url = $1
  LIMIT 1`

const cloudinaryPublicId = (url) =>
  /^https:\/\/res\.cloudinary\.com\/.+?\/upload\/(?:[^/]*,[^/]*\/)?(?:v\d+\/)?(.+?)(?:\.[a-z0-9]+)?$/i.exec(url)?.[1] ?? null

async function removeOne(ref) {
  if (isPrivateUrl(ref)) {
    await removePrivateDocument(ref)
    return
  }
  const publicId = isLocalPublicId(ref) ? ref : localPublicIdFromUrl(ref) ?? cloudinaryPublicId(ref)
  // Anything else is not a file this server stores (an external address).
  if (!publicId) return
  if (isLocalPublicId(publicId)) {
    await deleteLocalImage(publicId)
    return
  }
  const { UploadsService } = await import('../../uploads/uploads.service.js')
  await new UploadsService().deleteImage(publicId)
}

/** @returns {Promise<string[]>} the ones that could not be removed yet */
export async function removeStoredFiles(refs) {
  const left = []
  for (const ref of refs) {
    try {
      const { rows } = await query(STILL_USED_SQL, [ref])
      if (!rows.length) await removeOne(ref)
    } catch (err) {
      logger.warn({ err: err.message }, 'Could not remove a stored file of an erased account; will retry')
      left.push(ref)
    }
  }
  return left
}
