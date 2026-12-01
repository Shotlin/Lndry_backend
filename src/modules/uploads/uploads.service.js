import { env } from '../../config/env.js'
import { logger } from '../../config/logger.js'
import {
  buildCloudinaryUrl,
  buildCloudinaryVariants,
  cloudinary,
} from '../../config/cloudinary.js'
import { uploadImageWithCloudinaryFallback } from '../../utils/cloudinary-upload.js'
import { deleteLocalImage, isLocalPublicId, saveLocalImage } from '../../utils/local-image-storage.js'

/**
 * Uploads service — Cloudinary image management
 */
export class UploadsService {
  /**
   * Upload a single image to Cloudinary
   * @param {ReadableStream} fileStream
   * @param {object} options - { folder, publicId }
   * @returns {Promise<{ url: string, publicId: string }>}
   */
  async uploadImage(fileStream, { folder, publicId } = {}) {
    // STORAGE_DRIVER=local: compress to WebP and keep the file on this server instead of Cloudinary.
    if (env.STORAGE_DRIVER === 'local') {
      try {
        return await saveLocalImage(fileStream, { folder })
      } catch (error) {
        logger.error({ err: error }, 'Local image save failed')
        throw error
      }
    }

    try {
      const result = await uploadImageWithCloudinaryFallback(fileStream, {
        folder: folder || `${env.CLOUDINARY_FOLDER}/garment_rates`,
        public_id: publicId,
        resource_type: 'image',
        transformation: [
          { quality: 'auto', fetch_format: 'auto' },
        ],
      })

      const asset = {
        publicId: result.public_id,
        version: result.version,
      }

      return {
        url: buildCloudinaryUrl(asset, 'default'),
        originalUrl: result.secure_url,
        publicId: result.public_id,
        width: result.width,
        height: result.height,
        format: result.format,
        bytes: result.bytes,
        variants: buildCloudinaryVariants(asset),
      }
    } catch (error) {
      logger.error({ err: error }, 'Cloudinary upload failed')
      throw error
    }
  }

  /**
   * Upload multiple images
   * @param {Array<{ file: ReadableStream, filename: string }>} files
   * @returns {Promise<Array>}
   */
  async uploadMultipleImages(files) {
    const results = []
    for (const file of files) {
      const result = await this.uploadImage(file.file, {
        folder: `${env.CLOUDINARY_FOLDER}/garment_rates`,
      })
      results.push(result)
    }
    return results
  }

  async uploadFile(fileBuffer, filename, folder = 'lndry/theme-assets') {
    const safeFilename = `${filename || 'asset'}`
      .trim()
      .replace(/[^\w.-]+/g, '_')

    return new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          resource_type: 'raw',
          folder,
          public_id: safeFilename,
        },
        (err, result) => {
          if (err) reject(err)
          else resolve({ url: result.secure_url, publicId: result.public_id })
        }
      )
      stream.end(fileBuffer)
    })
  }

  /**
   * Delete an image from Cloudinary by public_id
   * @param {string} publicId
   */
  async deleteImage(publicId) {
    // Files saved by the local driver carry a "local/" publicId; everything else is a Cloudinary asset.
    if (isLocalPublicId(publicId)) {
      return deleteLocalImage(publicId)
    }

    try {
      const result = await cloudinary.uploader.destroy(publicId)
      logger.info({ publicId, result: result.result }, 'Image deleted from Cloudinary')
      return { success: result.result === 'ok' }
    } catch (err) {
      logger.error({ err, publicId }, 'Failed to delete image from Cloudinary')
      throw err
    }
  }
}
