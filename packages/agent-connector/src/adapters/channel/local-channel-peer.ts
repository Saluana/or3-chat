/**
 * The host's side of the loopback link to the OR3 channel running inside an
 * OpenClaw gateway on this computer. The plugin publishes its address and a
 * per-start secret in an owner-only file in that profile's state directory;
 * no gateway token is read or used.
 */
import { isRecord } from '../../contracts/index.ts'
import { constants, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PROFILE_ID_PATTERN } from '../../catalog/reviewed-catalog.ts'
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
  /** Omitted for a profile's primary agent, including on older gateways. */
  agentId?: string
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
    await using handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await handle.stat()
    // Check the file actually read. Anyone able to write it could impersonate the agent.
    if (!info.isFile() || info.size > 16 * 1024) throw offline()
    if (process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid?.())) throw offline()
    const buffer = Buffer.alloc(info.size)
    if ((await handle.read(buffer)).bytesRead !== info.size) throw offline()
    const value = JSON.parse(buffer.toString('utf8')) as { url?: unknown; secret?: unknown }
    if (typeof value.url !== 'string' || !LOOPBACK_ORIGIN.test(value.url)) throw offline()
    if (typeof value.secret !== 'string' || value.secret.length < 32) throw offline()
    return { url: value.url, secret: value.secret }
  } catch {
    throw offline()
  }
}

function channelCaller(file: string, options: LocalChannelPeerOptions) {
  return async function call<T>(operation: string, input: object, signal?: AbortSignal): Promise<T> {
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
        body: JSON.stringify(options.agentId ? { ...input, agentId: options.agentId } : input),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      // Bound even chunked responses before parsing untrusted JSON.
      const reader = response.body?.getReader()
      if (!reader) throw offline()
      const chunks: Uint8Array[] = []
      // Up to 64 avatars of 64 KiB each, plus their names and the envelope.
      let remaining = (operation === 'agents' ? 5 : 4) * 1024 * 1024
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
      throw Object.assign(new ChannelTransportError('The agent refused the request', false), { refused: true })
    }
    if (response.status === 422 && isRecord(body) && isRecord(body.error)) {
      if (body.error.code === 'agent_offline') throw new ChannelTransportError('The agent is not running', false)
      if (isChannelErrorCode(body.error.code)) throw new ChannelError(body.error.code, 'The agent refused the request')
    }
    throw new ChannelTransportError('The agent could not complete the request', true)
  }
}

/** Probe the actual profile's channel without registering a callback or creating a chat. */
export async function localChannelReady(stateDir: string): Promise<boolean> {
  const file = join(stateDir, CHANNEL_PEER_DIRECTORY, CHANNEL_PEER_FILE)
  try {
    const result = await channelCaller(file, { timeoutMs: 1000 })<unknown>('diagnostics', {})
    return isRecord(result) && typeof result.pending === 'number'
  } catch {
    return false
  }
}

/**
 * Listing does not start a callback listener or send any binding information. An OpenClaw that answers
 * but can't list is an older one with a single agent. One that doesn't answer throws.
 */
export function listLocalChannelAgents(profileId: string, homeDir?: string) {
  const file = localChannelPeerFile(profileId, homeDir)
  return channelCaller(file, { timeoutMs: 1000 })<unknown>('agents', {}).catch((error: { refused?: true }) => {
    if (error.refused) return undefined
    throw error
  })
}

export async function createLocalChannelPeer(
  profileId: string,
  callbackOrigin: string,
  options: LocalChannelPeerOptions = {},
): Promise<OpenClawChannelPeer> {
  if (!LOOPBACK_ORIGIN.test(callbackOrigin)) throw offline()
  if (options.agentId !== undefined && !PROFILE_ID_PATTERN.test(options.agentId)) throw offline()
  const file = localChannelPeerFile(profileId, options.homeDir)
  await discover(file)
  const call = channelCaller(file, options)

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
