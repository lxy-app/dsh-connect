import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'

const MAX_BODY_BYTES = 256 * 1024
const PROBE_TIMEOUT_MS = 5_000
const EXPECTED_ACCEPT_CH = 'Sec-CH-UA-Model, Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List'

interface ProbeResponse {
  status: number
  contentType: string | string[]
  acceptCh: string | string[]
  contentSecurityPolicy: string | string[]
  body: string
}

interface NormalizedProbeResponse extends ProbeResponse {
  contentType: string
  acceptCh: string
  contentSecurityPolicy: string
}

function boundedGet(url: string, signal?: AbortSignal): Promise<ProbeResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('web_unreachable'))
      return
    }
    const target = new URL(url)
    const get = target.protocol === 'http:' ? httpGet : target.protocol === 'https:' ? httpsGet : undefined
    if (get === undefined) {
      reject(new Error('web_incompatible'))
      return
    }
    const request = get(target, {
      headers: { accept: '*/*', connection: 'close' },
      agent: false,
      timeout: PROBE_TIMEOUT_MS,
    }, (response) => {
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.byteLength
        if (size > MAX_BODY_BYTES) {
          response.destroy(new Error('web_incompatible'))
          return
        }
        chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', () => {
        const headers = response.headers
        resolve({
          status: response.statusCode ?? 0,
          contentType: headers['content-type'] ?? '',
          acceptCh: headers['accept-ch'] ?? '',
          contentSecurityPolicy: headers['content-security-policy'] ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    const abort = (): void => {
      request.destroy(new Error('web_unreachable'))
    }
    signal?.addEventListener('abort', abort, { once: true })
    request.on('close', () => signal?.removeEventListener('abort', abort))
    request.on('timeout', () => request.destroy(new Error('web_unreachable')))
    request.on('error', reject)
    request.end()
  })
}

function headerValue(value: string | string[]): string {
  return Array.isArray(value) ? value.join(', ') : value
}

async function getNormalized(url: string, signal?: AbortSignal): Promise<NormalizedProbeResponse> {
  const response = await boundedGet(url, signal)
  return {
    ...response,
    contentType: headerValue(response.contentType),
    acceptCh: headerValue(response.acceptCh),
    contentSecurityPolicy: headerValue(response.contentSecurityPolicy),
  }
}

export async function probeDshWeb(localOrigin: string, signal?: AbortSignal): Promise<void> {
  const origin = new URL(localOrigin)
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.pathname !== '/') {
    throw new Error('profile_invalid')
  }
  let root: NormalizedProbeResponse
  let pairing: NormalizedProbeResponse
  try {
    ;[root, pairing] = await Promise.all([
      getNormalized(new URL('/', origin).href, signal),
      getNormalized(new URL('/pairing/client.js', origin).href, signal),
    ])
  } catch (error) {
    if (error instanceof Error && error.message === 'web_incompatible') throw error
    throw new Error('web_unreachable', { cause: error })
  }
  const rootMatches = root.status === 401
    && root.contentType.toLowerCase().startsWith('text/html')
    && root.acceptCh === EXPECTED_ACCEPT_CH
    && root.body.includes('id="token-form"')
    && root.body.includes('<dsh-device-pairing')
    && root.contentSecurityPolicy.includes("default-src 'none'")
  const pairingMatches = pairing.status === 200
    && pairing.contentType.toLowerCase().startsWith('text/javascript')
    && pairing.body.length > 0
    && pairing.body.length <= MAX_BODY_BYTES
    && /pairing/iu.test(pairing.body)
  if (!rootMatches || !pairingMatches) throw new Error('web_identity_mismatch')
}
