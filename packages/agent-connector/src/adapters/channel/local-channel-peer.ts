/**
 * The host's side of the loopback link to the OR3 channel running inside an
 * OpenClaw gateway on this computer. The plugin publishes its address and a
 * per-start secret in an owner-only file in that profile's state directory;
 * no gateway token is read or used.
 */
import { isRecord } from '../../contracts/index.ts'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ChannelError, ChannelTransportError, isChannelErrorCode } from './channel-contract.ts'
import type { ChannelReplyLookup, ChannelReplyResult } from './channel-contract.ts'
import type { ChannelPeerDiagnostics, OpenClawChannelPeer } from './openclaw-channel-adapter.ts'

export const CHANNEL_PEER_PATH = '/or3-channel/v1/'
export const CHANNEL_PEER_FILE = 'peer.json'
export const CHANNEL_PEER_DIRECTORY = 'or3-channel'

const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/

export interface LocalChannelPeerOptions {
  /** Where the OpenClaw profile directories live. Defaults to the user's home. */
  homeDir?: string
  timeoutMs?: number
}

function offline(): Error {
  return Object.assign(new Error('agent_offline'), { code: 'agent_offline' })
}

export function localChannelPeerFile(profileId: string, homeDir = homedir()): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profileId)) throw offline()
  const state = profileId === 'default' ? '.openclaw' : `.openclaw-${profileId}`
  return join(homeDir, state, CHANNEL_PEER_DIRECTORY, CHANNEL_PEER_FILE)
}

/** Read for every call: a restarted gateway has a new port and secret. */
async function discover(file: string): Promise<{ url: string; secret: string }> {
  try {
    const info = await lstat(file)
    // Anyone able to write this file could impersonate the agent.
    if (!info.isFile()) throw offline()
    if (process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid?.())) throw offline()
    const value = JSON.parse(await readFile(file, 'utf8')) as { url?: unknown; secret?: unknown }
    if (typeof value.url !== 'string' || !LOOPBACK_ORIGIN.test(value.url)) throw offline()
    if (typeof value.secret !== 'string' || value.secret.length < 32) throw offline()
    return { url: value.url, secret: value.secret }
  } catch {
    throw offline()
  }
}

/**
 * Resolves only when the plugin has published its address, so a gateway that is
 * not running fails the connection immediately.
 */
export async function createLocalChannelPeer(
  profileId: string,
  callbackOrigin: string,
  options: LocalChannelPeerOptions = {},
): Promise<OpenClawChannelPeer> {
  if (!LOOPBACK_ORIGIN.test(callbackOrigin)) throw offline()
  const file = localChannelPeerFile(profileId, options.homeDir)
  await discover(file)

  async function call<T>(operation: string, input: unknown, signal?: AbortSignal): Promise<T> {
    let target: { url: string; secret: string }
    try {
      target = await discover(file)
    } catch {
      throw new ChannelTransportError('The agent is not running', false)
    }
    let response: Response
    let body: unknown
    try {
      const timeout = AbortSignal.timeout(operation === 'events' ? 30_000 : options.timeoutMs ?? 30_000)
      response = await fetch(target.url + CHANNEL_PEER_PATH + operation, {
        method: 'POST',
        headers: { authorization: `Bearer ${target.secret}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      // Bound even chunked responses before parsing untrusted JSON.
      const reader = response.body?.getReader()
      if (!reader) throw offline()
      const chunks: Uint8Array[] = []
      let remaining = 4 * 1024 * 1024
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        remaining -= chunk.value.length
        if (remaining < 0) {
          await reader.cancel()
          throw offline()
        }
        chunks.push(chunk.value)
      }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch (error) {
      // A refused connection cannot have delivered anything. Anything else might have.
      const refused = (error as { cause?: { code?: unknown } }).cause?.code === 'ECONNREFUSED'
      throw new ChannelTransportError('The agent could not be reached', !refused)
    }
    if (response.ok) return body as T
    // Refused by the endpoint itself, before the channel saw it.
    if ([400, 401, 403, 404].includes(response.status)) {
      throw new ChannelTransportError('The agent refused the request', false)
    }
    if (response.status === 422 && isRecord(body) && isRecord(body.error) && isChannelErrorCode(body.error.code)) {
      throw new ChannelError(body.error.code, 'The agent refused the request')
    }
    throw new ChannelTransportError('The agent could not complete the request', true)
  }

  return {
    describe: () => call('describe', { callbackOrigin, features: ['media'] }),
    async resolveSessionKey(input) {
      return (await call<{ sessionKey: string }>('resolve-session', input)).sessionKey
    },
    async applyCredential(credential) {
      await call('credential', { ...credential, callbackOrigin })
    },
    deliverReply: (reply) => call<ChannelReplyResult>('reply', reply),
    lookupReply: (bindingId, requestId) => call<ChannelReplyLookup>('reply-status', { bindingId, requestId }),
    diagnostics: () => call<ChannelPeerDiagnostics>('diagnostics', {}),
    pendingApprovals: (input, signal) => call('approvals', input, signal),
    events: (input, signal) => call('events', input, signal),
    stop: (input) => call('stop', input),
    settings: (input) => call('settings', input),
    answer: (input) => call('answer', input),
    decideApproval: (input) => call<{ status: 'accepted' | 'rejected' }>('decide', input),
    async flushQueue() {
      await call('flush', { callbackOrigin })
    },
  }
}
