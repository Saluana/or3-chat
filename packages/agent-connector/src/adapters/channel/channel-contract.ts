/**
 * The small Channel contract: (1) one scoped plugin binding, (2) a typed private
 * message envelope, (3) persist before acknowledging, (4) replies that stay in
 * their conversation and admit uncertainty, (5) no privileged commands through chat text.
 * Data and validation only; nothing here grants authority.
 */
import { createHash } from 'node:crypto'
import { CHANNEL_ATTACHMENTS } from '../../catalog/reviewed-catalog.ts'
import { guardOutboundChannelText } from './channel-text-guard.ts'

export { guardOutboundChannelText, commandWords } from './channel-text-guard.ts'
export type { ChannelTextCategory, ChannelTextGuardResult } from './channel-text-guard.ts'

export const CHANNEL_SESSION_ISOLATION = 'per-conversation'
export const MAX_CHANNEL_TEXT_BYTES = 64 * 1024

export type ChannelErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'binding_revoked'
  | 'scope_violation'
  | 'incompatible_session_isolation'
  | 'session_isolation_violation'
  | 'event_id_conflict'
  | 'request_id_conflict'
  | 'reply_correlation_rejected'
  | 'destination_mismatch'
  | 'stale_authorization'
  | 'privileged_command_blocked'
  | 'persistence_failed'
  | 'bridge_closed'

const STATUS: Record<ChannelErrorCode, number> = {
  invalid_request: 400,
  unauthorized: 401,
  binding_revoked: 401,
  scope_violation: 422,
  incompatible_session_isolation: 422,
  session_isolation_violation: 409,
  event_id_conflict: 409,
  request_id_conflict: 409,
  reply_correlation_rejected: 409,
  destination_mismatch: 409,
  stale_authorization: 409,
  privileged_command_blocked: 422,
  persistence_failed: 503,
  bridge_closed: 503,
}

export function isChannelErrorCode(value: unknown): value is ChannelErrorCode {
  return typeof value === 'string' && Object.hasOwn(STATUS, value)
}

/** Messages are safe to show and log: they never include message content. */
export class ChannelError extends Error {
  readonly code: ChannelErrorCode
  readonly status: number
  readonly remediation: string | undefined
  constructor(code: ChannelErrorCode, message: string, remediation?: string) {
    super(message)
    this.name = 'ChannelError'
    this.code = code
    this.status = STATUS[code]
    this.remediation = remediation
  }
}

/**
 * Thrown by a reply port. `sent: false` asserts the destination cannot have
 * received the reply. Every other failure is treated as uncertain.
 */
export class ChannelTransportError extends Error {
  readonly sent: boolean
  /** Lets the connector report a message that certainly never left as an offline agent. */
  readonly code: 'agent_offline' | undefined
  constructor(message: string, sent: boolean) {
    super(message)
    this.name = 'ChannelTransportError'
    this.sent = sent
    this.code = sent ? undefined : 'agent_offline'
  }
}

export interface ChannelCapabilities {
  proactiveMessages: boolean
  scheduling: boolean
  sessionIsolationMode: string
}
export interface ChannelPluginIdentity {
  pluginId: string
  instanceId: string
  agentId: string
}
export interface ChannelBinding {
  bindingId: string
  ownerId: string
  workspaceId: string
  plugin: ChannelPluginIdentity
  capabilities: ChannelCapabilities
  /** SHA-256 of the current token; empty once revoked. */
  tokenHash: string
  /**
   * The token replaced by the last rotation. It stays valid until
   * `previousTokenExpiresAt` or the first use of the new one, so a rotation
   * interrupted in transit cannot lock the plugin out.
   */
  previousTokenHash?: string
  previousTokenExpiresAt?: number
  authorizationGeneration: number
  createdAt: number
  revokedAt?: number
}
export interface ChannelCredential {
  bindingId: string
  token: string
  authorizationGeneration: number
}
export interface ChannelFile {
  name: string
  mimeType: string
  dataBase64: string
}
export type ChannelFileInfo = Omit<ChannelFile, 'dataBase64'> & { sizeBytes: number; sha256: string }

export function fileInfo({ name, mimeType, dataBase64 }: ChannelFile): ChannelFileInfo {
  const bytes = Buffer.from(dataBase64, 'base64')
  return { name, mimeType, sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

function parseFiles(value: unknown, outgoing: boolean): ChannelFile[] | undefined {
  if (value === undefined) return
  const invalid = () => new ChannelError('invalid_request', 'Invalid file or file limit exceeded')
  if (!Array.isArray(value) || value.length > 16) throw invalid()
  if (!value.length) return
  let remaining = CHANNEL_ATTACHMENTS.maxBytes
  return value.map((file) => {
    const { name, mimeType, dataBase64 } = channelRecord(file, ['name', 'mimeType', 'dataBase64'], 'file')
    if (typeof name !== 'string' || !name.trim() || name.length > 255 || /[/\\\p{Cc}\p{Bidi_Control}]/u.test(name) ||
        name === '.' || name === '..' || typeof mimeType !== 'string' ||
        !/^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i.test(mimeType) ||
        (outgoing && !CHANNEL_ATTACHMENTS.allowedMimeTypes.includes(mimeType)) ||
        typeof dataBase64 !== 'string' || !dataBase64 || dataBase64.length > Math.ceil(remaining / 3) * 4) throw invalid()
    const bytes = Buffer.from(dataBase64, 'base64')
    remaining -= bytes.length
    if (remaining < 0 || bytes.toString('base64') !== dataBase64) throw invalid()
    return { name, mimeType, dataBase64 }
  })
}

export interface ChannelInboundEvent {
  media?: ChannelFile[]
  eventId: string
  conversationId: string
  senderBindingId: string
  sessionKey: string
  timestamp: number
  content: { type: 'text'; text: string }
  /** The user request this answers. Absent for briefings and proactive messages. */
  replyToRequestId?: string
  /**
   * How that request ended when there is no answer: the text is then only a
   * notice. `outcome_unknown` leaves the request uncertain, not completed.
   */
  turnOutcome?: ChannelTurnOutcome
}
export type ChannelTurnOutcome = 'completed_no_reply' | 'outcome_unknown'

export interface PersistedChannelEvent extends ChannelInboundEvent {
  bindingId: string
  ownerId: string
  workspaceId: string
  receivedAt: number
  /** Agent-authored content is data. It can never create approval controls. */
  trust: 'untrusted'
}
export interface ChannelConversationRoute {
  bindingId: string
  ownerId: string
  workspaceId: string
  conversationId: string
  remoteSessionKey: string
}
export interface ChannelDeliveryAck {
  eventId: string
  status: 'persisted' | 'duplicate'
}
export interface ChannelReply {
  bindingId: string
  requestId: string
  conversationId: string
  /** Only an event delivered by the plugin can be targeted. */
  replyTargetEventId?: string
  remoteSessionKey: string
  authorizationGeneration: number
  text: string
}
export type ChannelReplyState = 'sending' | 'accepted' | 'rejected' | 'uncertain' | 'not_sent'
export interface ChannelDelivery extends ChannelReply {
  attachments?: ChannelFile[]
}
export interface ChannelReplyRecord extends ChannelReply {
  attachments?: ChannelFileInfo[]
  state: ChannelReplyState
  /** True only after the destination confirmed it accepted the reply. */
  consumed: boolean
  errorCode?: string
  createdAt: number
  updatedAt: number
}
export type ChannelReplyResult =
  | { status: 'accepted' }
  | { status: 'rejected'; code: string }
  | { status: 'uncertain' }
export type ChannelReplyLookup =
  | { status: 'accepted' | 'uncertain' | 'unknown' }
  | { status: 'rejected'; code: string }
export interface ChannelReplyPort {
  deliverReply(reply: ChannelDelivery): Promise<ChannelReplyResult>
  lookupReply(bindingId: string, requestId: string): Promise<ChannelReplyLookup>
  /** Sends what the agent queued while this computer could not take it. */
  flushQueue?(): Promise<void>
}

/**
 * Host storage. It must survive a connector restart, and the methods marked
 * atomic must be a single transaction.
 */
export interface ChannelPersistencePort {
  /** A removed connection only comes back when its owner connects the same agent again: `revive`. */
  saveBinding(binding: ChannelBinding, revive?: boolean): Promise<void>
  getBinding(bindingId: string): Promise<ChannelBinding | undefined>
  listBindings(): Promise<ChannelBinding[]>
  /**
   * Atomic. `conflict` when this conversation already has another session, or
   * the session already belongs to any other conversation.
   */
  claimConversationRoute(route: ChannelConversationRoute): Promise<'claimed' | 'matched' | 'conflict'>
  getConversationRoute(bindingId: string, conversationId: string): Promise<ChannelConversationRoute | undefined>
  /**
   * Atomic, keyed by (bindingId, eventId) and durable before it resolves. A
   * retry is `duplicate`. The same ID with another destination or body is
   * `conflict`, never silently dropped.
   */
  persistInboundEvent(event: PersistedChannelEvent): Promise<{ persisted: boolean; duplicate: boolean; conflict?: boolean }>
  getInboundEvent(bindingId: string, eventId: string): Promise<PersistedChannelEvent | undefined>
  /** Atomic insert-if-absent keyed by (bindingId, requestId). */
  createReply(record: ChannelReplyRecord): Promise<{ created: boolean; record: ChannelReplyRecord }>
  updateReply(record: ChannelReplyRecord): Promise<void>
  getReply(bindingId: string, requestId: string): Promise<ChannelReplyRecord | undefined>
  listReplies(bindingId: string): Promise<ChannelReplyRecord[]>
}

/** Wake notifications carry identifiers only, never names or message text. */
export interface ChannelNotice {
  kind: 'channel_message'
  bindingId: string
  conversationId: string
  eventId: string
}
export interface ChannelNotificationPort {
  listTargets(route: ChannelConversationRoute): Promise<Array<{ deviceId: string; muted: boolean }>>
  notify(deviceId: string, notice: ChannelNotice): Promise<void>
}

type Fields = Record<string, unknown>

/** Exact keys: an unexpected field is a contract violation, not ignored input. */
export function channelRecord(value: unknown, keys: readonly string[], name: string): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ChannelError('invalid_request', `${name} must be an object`)
  }
  const extra = Object.keys(value).filter((key) => !keys.includes(key))
  if (extra.some((key) => key === 'ownerId' || key === 'workspaceId')) {
    throw new ChannelError('scope_violation', 'A plugin cannot choose an OR3 user or workspace')
  }
  if (extra.length) throw new ChannelError('invalid_request', `${name} has unsupported fields`)
  return value as Fields
}

export function channelId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[^\s\p{Cc}\p{Cf}]{1,256}$/u.test(value)) {
    throw new ChannelError('invalid_request', `${name} must be a short identifier without spaces`)
  }
  return value
}

function channelText(value: unknown, files?: ChannelFile[]): string {
  if (typeof value !== 'string' || (!value.trim() && !files?.length)) throw new ChannelError('invalid_request', 'Text is required')
  if (Buffer.byteLength(value, 'utf8') > MAX_CHANNEL_TEXT_BYTES) {
    throw new ChannelError('invalid_request', 'Text is too large')
  }
  return value
}

export function parseChannelIdentity(value: unknown): ChannelPluginIdentity {
  const input = channelRecord(value, ['pluginId', 'instanceId', 'agentId'], 'identity')
  const agentId = channelId(input.agentId, 'agentId')
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(agentId)) {
    throw new ChannelError('invalid_request', 'agentId must be a lowercase agent name')
  }
  return { pluginId: channelId(input.pluginId, 'pluginId'), instanceId: channelId(input.instanceId, 'instanceId'), agentId }
}

export function assertSessionIsolation(mode: unknown): void {
  if (mode === CHANNEL_SESSION_ISOLATION) return
  const shown = typeof mode === 'string' && /^[a-z-]{1,40}$/.test(mode) ? `"${mode}"` : 'missing or unknown'
  throw new ChannelError(
    'incompatible_session_isolation',
    `This agent cannot be connected: its session mode is ${shown}, so two chats could share one memory.`,
    'Set the OR3 channel option sessionMode to "per-conversation" on the computer running the agent, restart its gateway, then connect again. OpenClaw\'s main, per-peer and per-channel-peer scopes are not enough.',
  )
}

export function parseChannelCapabilities(value: unknown): ChannelCapabilities {
  const input = channelRecord(value, ['proactiveMessages', 'scheduling', 'sessionIsolationMode'], 'capabilities')
  assertSessionIsolation(input.sessionIsolationMode)
  if (typeof input.proactiveMessages !== 'boolean' || typeof input.scheduling !== 'boolean') {
    throw new ChannelError('invalid_request', 'Capabilities must be declared as true or false')
  }
  return {
    proactiveMessages: input.proactiveMessages,
    scheduling: input.scheduling,
    sessionIsolationMode: CHANNEL_SESSION_ISOLATION,
  }
}

/** Private messages only. Groups and implicit routing are refused. */
export function parseChannelInboundEvent(value: unknown): ChannelInboundEvent {
  const input = channelRecord(value, ['eventId', 'conversationId', 'senderBindingId', 'sessionKey', 'timestamp', 'content', 'replyToRequestId', 'turnOutcome', 'media'], 'event')
  const media = parseFiles(input.media, false)
  const content = channelRecord(input.content, ['type', 'text'], 'content')
  if (content.type !== 'text') throw new ChannelError('invalid_request', 'Only private text is supported')
  if (!Number.isSafeInteger(input.timestamp) || (input.timestamp as number) <= 0) {
    throw new ChannelError('invalid_request', 'timestamp must be a positive integer')
  }
  const { turnOutcome } = input
  if (turnOutcome !== undefined && turnOutcome !== 'completed_no_reply' && turnOutcome !== 'outcome_unknown') {
    throw new ChannelError('invalid_request', 'turnOutcome is not supported')
  }
  if (turnOutcome !== undefined && input.replyToRequestId === undefined) {
    throw new ChannelError('invalid_request', 'turnOutcome needs the request it belongs to')
  }
  return {
    eventId: channelId(input.eventId, 'eventId'),
    conversationId: channelId(input.conversationId, 'conversationId'),
    senderBindingId: channelId(input.senderBindingId, 'senderBindingId'),
    sessionKey: channelId(input.sessionKey, 'sessionKey'),
    timestamp: input.timestamp as number,
    content: { type: 'text', text: channelText(content.text, media) },
    ...(media && { media }),
    ...(input.replyToRequestId === undefined
      ? {}
      : { replyToRequestId: channelId(input.replyToRequestId, 'replyToRequestId') }),
    ...(turnOutcome === undefined ? {} : { turnOutcome }),
  }
}

export function parseChannelReply(value: unknown): ChannelDelivery {
  const input = channelRecord(value, ['bindingId', 'requestId', 'conversationId', 'replyTargetEventId', 'remoteSessionKey', 'authorizationGeneration', 'text', 'attachments'], 'reply')
  const attachments = parseFiles(input.attachments, true)
  if (!Number.isSafeInteger(input.authorizationGeneration)) {
    throw new ChannelError('invalid_request', 'authorizationGeneration is required')
  }
  return {
    bindingId: channelId(input.bindingId, 'bindingId'),
    requestId: channelId(input.requestId, 'requestId'),
    conversationId: channelId(input.conversationId, 'conversationId'),
    ...(input.replyTargetEventId === undefined
      ? {}
      : { replyTargetEventId: channelId(input.replyTargetEventId, 'replyTargetEventId') }),
    remoteSessionKey: channelId(input.remoteSessionKey, 'remoteSessionKey'),
    authorizationGeneration: input.authorizationGeneration as number,
    text: channelText(input.text, attachments),
    ...(attachments && { attachments }),
  }
}

export function assertOutboundChannelText(text: string): void {
  const result = guardOutboundChannelText(text)
  if (!result.allowed) throw new ChannelError(result.code, result.message, result.remediation)
}
