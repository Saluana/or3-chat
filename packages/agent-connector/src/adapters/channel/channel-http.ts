/**
 * Local inbound delivery endpoint for the agent-side plugin. Mount it on a
 * loopback listener only. It serves no browser: any Origin is refused.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ChannelError } from './channel-contract.ts'
import type { ChannelHostBridge } from './channel-host-bridge.ts'

export const CHANNEL_REGISTER_PATH = '/channel/v1/register'
export const CHANNEL_EVENTS_PATH = '/channel/v1/events'
const MAX_BODY_BYTES = 256 * 1024
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

function send(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function readJson(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new ChannelError('invalid_request', 'Request is too large')
    chunks.push(chunk as Buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ChannelError('invalid_request', 'Request must be valid JSON')
  }
}

export function createChannelHttpHandler(bridge: ChannelHostBridge) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      // Refuse remote peers, browsers and rebound DNS names before reading input.
      if (
        !LOOPBACK.has(req.socket.remoteAddress ?? '') ||
        req.headers.origin !== undefined ||
        !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(req.headers.host ?? '')
      ) {
        return send(res, 403, { error: { code: 'forbidden', message: 'Local plugin access only' } })
      }
      const path = req.url
      if (req.method !== 'POST' || (path !== CHANNEL_REGISTER_PATH && path !== CHANNEL_EVENTS_PATH)) {
        return send(res, 404, { error: { code: 'not_found', message: 'Not found' } })
      }
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
        throw new ChannelError('invalid_request', 'Requests must be application/json')
      }
      if (path === CHANNEL_REGISTER_PATH) return send(res, 201, await bridge.registerPlugin(await readJson(req)))
      const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1]
      if (!token) throw new ChannelError('unauthorized', 'A channel credential is required')
      await bridge.verifyCredential(token)
      return send(res, 200, await bridge.deliverInbound(token, await readJson(req, 8 * 1024 * 1024)))
    } catch (error) {
      if (error instanceof ChannelError) {
        return send(res, error.status, { error: { code: error.code, message: error.message, remediation: error.remediation } })
      }
      // Storage failures are retriable and must not leak details.
      return send(res, 503, { error: { code: 'unavailable', message: 'The message was not stored; retry it' } })
    }
  }
}
