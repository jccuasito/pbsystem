import { gzip } from 'node:zlib'
import { promisify } from 'node:util'
import { getRequestHeader, getResponseHeader, getRequestURL, removeResponseHeader, setHeader } from 'h3'

const zip = promisify(gzip)
let active = 0
let largeActive = 0

function acceptsGzip(value: string) {
  const encodings = value.toLowerCase().split(',').map(part => {
    const [name, ...options] = part.trim().split(';')
    const quality = options.find(option => option.trim().startsWith('q='))
    return { name, q: quality ? Number(quality.trim().slice(2)) : 1 }
  })
  const option = encodings.find(item => item.name === 'gzip') || encodings.find(item => item.name === '*')
  return !!option && Number.isFinite(option.q) && option.q > 0
}

/** Compress large JSON reads only; never cache a financial response or buffer a stream. */
export async function compressJsonResponse(event: any, response: { body?: any }) {
  const path = getRequestURL(event).pathname
  if (event.method !== 'GET' || !path.startsWith('/api/') || path.startsWith('/api/auth/') || path.startsWith('/api/employee-portal/auth/')) return
  if (event.node.res.statusCode !== 200 || getResponseHeader(event, 'Content-Encoding') || getResponseHeader(event, 'Content-Range')) return
  const type = String(getResponseHeader(event, 'Content-Type') || '')
  if (type && !type.includes('application/json')) return
  const body = response.body
  if (!body || typeof body !== 'object' || Buffer.isBuffer(body) || ArrayBuffer.isView(body) || typeof body.pipe === 'function' || typeof body.getReader === 'function' || typeof body.arrayBuffer === 'function' || body instanceof Error) return
  const vary = String(getResponseHeader(event, 'Vary') || '').split(',').map(value => value.trim()).filter(Boolean)
  if (!vary.some(value => value.toLowerCase() === 'accept-encoding') && !vary.includes('*')) setHeader(event, 'Vary', [...vary, 'Accept-Encoding'].join(', '))
  if (!acceptsGzip(getRequestHeader(event, 'Accept-Encoding') || '') || active >= 4) return
  let json: string
  try { json = JSON.stringify(body) } catch { return }
  const size = Buffer.byteLength(json)
  if (size < 2048 || size > 16 * 1024 * 1024 || size > 8 * 1024 * 1024 && largeActive) return
  const large = size > 8 * 1024 * 1024
  if (large) largeActive++
  active++
  try {
    const compressed = await zip(json, { level: 1 })
    if (compressed.length >= size) return
    setHeader(event, 'Content-Type', 'application/json; charset=utf-8')
    setHeader(event, 'Content-Encoding', 'gzip')
    removeResponseHeader(event, 'Content-Length')
    response.body = compressed
  } catch { /* A compression failure must not fail a successful read. */ }
  finally { active--; if (large) largeActive-- }
}
