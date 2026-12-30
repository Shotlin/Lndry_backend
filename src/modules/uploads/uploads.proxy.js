import https from 'node:https'
import { env } from '../../config/env.js'

/**
 * Fetch rules for GET /uploads/proxy: only our own Cloudinary delivery URLs,
 * over https, size-capped, and only data types that a browser cannot execute.
 */
const PROXY_HOST = 'res.cloudinary.com'
export const PROXY_MAX_BYTES = 15 * 1024 * 1024
const MAX_REDIRECTS = 3
const SAFE_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif',
  'application/json', 'application/lottie+json', 'application/lottie+zip', 'application/octet-stream',
])

export function isAllowedProxyUrl(rawUrl, cloudName = env.CLOUDINARY_CLOUD_NAME) {
  try {
    const url = new URL(rawUrl)
    if (url.protocol !== 'https:' || url.hostname !== PROXY_HOST) return false
    if (url.port || url.username || url.password) return false
    return !cloudName || url.pathname.startsWith(`/${cloudName}/`)
  } catch {
    return false
  }
}

export function isSafeProxyType(contentType, url) {
  const type = `${contentType || ''}`.split(';')[0].trim().toLowerCase()
  if (SAFE_TYPES.has(type)) return true
  // A .lottie file is a zip archive and may be labelled as one.
  return type === 'application/zip' && new URL(url).pathname.toLowerCase().endsWith('.lottie')
}

export function downloadProxyCandidate(rawUrl, { redirectCount = 0, get = https.get } = {}) {
  return new Promise((resolve, reject) => {
    if (!isAllowedProxyUrl(rawUrl)) {
      reject(new Error('URL not allowed'))
      return
    }
    const request = get(new URL(rawUrl), { headers: { 'User-Agent': 'LNDRYProxy/1.0' } }, (response) => {
      const statusCode = response.statusCode ?? 0
      const location = response.headers.location

      if (statusCode >= 300 && statusCode < 400 && location) {
        response.resume()
        if (redirectCount >= MAX_REDIRECTS) {
          reject(new Error('Too many redirects'))
          return
        }
        downloadProxyCandidate(new URL(location, rawUrl).toString(), { redirectCount: redirectCount + 1, get })
          .then(resolve, reject)
        return
      }

      const chunks = []
      let total = 0
      const tooLarge = () => {
        request.destroy()
        reject(Object.assign(new Error('Upstream file is too large'), { statusCode: 413 }))
      }
      if (Number(response.headers['content-length']) > PROXY_MAX_BYTES) return tooLarge()
      response.on('data', (chunk) => {
        total += chunk.length
        if (total > PROXY_MAX_BYTES) return tooLarge()
        chunks.push(chunk)
      })
      response.on('end', () => resolve({ statusCode, headers: response.headers, buffer: Buffer.concat(chunks) }))
      response.on('error', reject)
    })

    request.setTimeout(8000, () => request.destroy(new Error('Upstream timed out')))
    request.on('error', reject)
  })
}
