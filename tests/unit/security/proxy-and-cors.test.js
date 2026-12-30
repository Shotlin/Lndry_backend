import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { downloadProxyCandidate, isAllowedProxyUrl, PROXY_MAX_BYTES } from '../../../src/modules/uploads/uploads.proxy.js'
import { buildOriginChecker } from '../../../src/utils/origin-allowlist.js'
import { sniffImageType } from '../../../src/modules/uploads/uploads.service.js'

const fakeGet = (responses) => vi.fn((url, options, cb) => {
  const next = responses.shift()
  const res = Readable.from(next.chunks || [Buffer.from('ok')])
  res.statusCode = next.status || 200
  res.headers = next.headers || {}
  const req = new EventEmitter()
  req.setTimeout = () => {}
  req.destroy = () => {}
  setImmediate(() => cb(res))
  return req
})
const OK = 'https://res.cloudinary.com/demo/raw/upload/a.json'

describe('upload proxy fetch rules', () => {
  it('accepts only https delivery URLs of our cloud', () => {
    expect(isAllowedProxyUrl(OK, 'demo')).toBe(true)
    expect(isAllowedProxyUrl('https://res.cloudinary.com/demo/../other/a.json', 'demo')).toBe(false)
    expect(isAllowedProxyUrl('https://res.cloudinary.com.example.org/demo/a', 'demo')).toBe(false)
    expect(isAllowedProxyUrl('https://user@res.cloudinary.com/demo/a', 'demo')).toBe(false)
    expect(isAllowedProxyUrl('not a url', 'demo')).toBe(false)
  })

  it('does not follow a redirect to another host', async () => {
    const get = fakeGet([{ status: 302, headers: { location: 'https://example.org/x' } }])
    await expect(downloadProxyCandidate(OK, { get })).rejects.toThrow('URL not allowed')
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('stops at 15 MB while streaming', async () => {
    const chunk = Buffer.alloc(PROXY_MAX_BYTES / 2 + 1)
    await expect(downloadProxyCandidate(OK, { get: fakeGet([{ chunks: [chunk, chunk] }]) }))
      .rejects.toMatchObject({ statusCode: 413 })
    const small = await downloadProxyCandidate(OK, { get: fakeGet([{}]) })
    expect(small.buffer.toString()).toBe('ok')
  })
})

describe('CORS and vercel.app', () => {
  const origin = 'https://some-app.vercel.app'
  it('trusts no vercel.app origin in production without an explicit list', () => {
    expect(buildOriginChecker({ NODE_ENV: 'production' })(origin)).toBe(false)
    expect(buildOriginChecker({ NODE_ENV: 'production', CORS_ORIGINS: origin })(origin)).toBe(true)
    const listed = buildOriginChecker({ NODE_ENV: 'production', CORS_ALLOWED_VERCEL_HOSTS: 'some-app.vercel.app' })
    expect(listed(origin)).toBe(true)
    expect(listed('https://another.vercel.app')).toBe(false)
  })
  it('keeps the development behaviour', () => {
    expect(buildOriginChecker({ NODE_ENV: 'development' })(origin)).toBe(true)
  })
})

describe('image content check', () => {
  it('recognises images by content, not by name', () => {
    expect(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('image/jpeg')
    expect(sniffImageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp')
    expect(sniffImageType(Buffer.from('<!doctype html><html>'))).toBe(null)
  })
})
