import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  assertOutboundChannelText,
  channelId,
  channelRecord,
  ChannelError,
  ChannelTransportError,
  parseChannelCapabilities,
  parseChannelIdentity,
  parseChannelInboundEvent,
  parseChannelReply,
  fileInfo,
  isChannelErrorCode,
} from './channel-contract.ts'
import { safeErrors } from '../../contracts/index.ts'
import type { SafeErrorCode } from '../../contracts/index.ts'
import type {
  ChannelBinding,
  ChannelConversationRoute,
  ChannelCredential,
  ChannelDeliveryAck,
  ChannelNotificationPort,
  ChannelPersistencePort,
  ChannelReply,
  ChannelDelivery,
  ChannelFileInfo,
  ChannelReplyPort,
  ChannelReplyRecord,
  ChannelReplyResult,
} from './channel-contract.ts'

const ENROLLMENT_TTL_MS = 5 * 60_000
/** How long a rotated-out token still authenticates if the new one is never used. */
export const CHANNEL_TOKEN_OVERLAP_MS = 30_000
const MAX_REJECTIONS = 50
const SHARED_SESSION = /^(?:global|unknown|agent:[^:]+:main)$/i
const REPLY_FIELDS = ['bindingId', 'requestId', 'conversationId', 'replyTargetEventId', 'remoteSessionKey', 'authorizationGeneration', 'text'] as const

type StoredReply = ChannelReply & { attachments?: ChannelFileInfo[] }

export interface ChannelHostBridgeOptions {
  persistence: ChannelPersistencePort
  notifications?: ChannelNotificationPort
  /** The only session key this conversation may use, when the adapter can derive it. */
  expectedSessionKey?: (binding: ChannelBinding, conversationId: string) => string
  now?: () => number
  /** Content-free codes for diagnostics. */
  onWarning?: (code: 'notification_failed' | 'delivery_rejected' | 'flush_failed') => void
}

/**
 * A reply record as callers see it. `dispatched: false` means the agent
 * certainly did not run it, so the request failed rather than the agent.
 */
export type ChannelReplyOutcome = ChannelReplyRecord & {
  dispatched?: false
  code?: SafeErrorCode
  message?: string
}

const REFUSAL_CODES: Record<string, SafeErrorCode> = {
  privileged_command_blocked: 'text_command_blocked',
  unauthorized: 'stale_authority',
  stale_authorization: 'stale_authority',
}

function rejectionCode(code: unknown) {
  return isChannelErrorCode(code) || code === 'context_missing' ? code : 'agent_rejected'
}

function replyOutcome(record: ChannelReplyRecord): ChannelReplyOutcome {
  let code: SafeErrorCode
  if (record.state === 'not_sent') code = 'agent_offline'
  // A conflicting request ID says nothing about what ran under it.
  else if (record.state !== 'rejected' || record.errorCode === 'request_id_conflict') return record
  else code = Object.hasOwn(REFUSAL_CODES, record.errorCode ?? '') ? REFUSAL_CODES[record.errorCode!]! : 'not_sent'
  return { ...record, dispatched: false, code, message: safeErrors[code] }
}

/** Reports the session the agent would really use for a conversation. */
export type ChannelSessionResolver = (input: { bindingId: string; conversationId: string }) => Promise<string>

/** Why an authenticated delivery was refused. Carries identifiers, never content. */
export interface ChannelRejection {
  bindingId: string
  code: string
  eventId?: string
  at: number
}

const ISOLATION_FIX =
  'Set the OR3 channel option sessionMode to "per-conversation", remove route bindings or session overrides for the or3 channel, restart the gateway and connect again.'

/** Routes two probe chats from the same sender and requires two separate sessions. */
export async function verifyChannelIsolation(input: {
  resolveSessionKey: ChannelSessionResolver
  bindingId: string
  expected?: ((conversationId: string) => string) | undefined
}): Promise<void> {
  const seen = new Set<string>()
  for (let probe = 0; probe < 2; probe++) {
    const conversationId = `probe-${randomUUID()}`
    const actual = await input.resolveSessionKey({ bindingId: input.bindingId, conversationId })
    const expected = input.expected?.(conversationId)
    if (
      typeof actual !== 'string' || !actual || SHARED_SESSION.test(actual) || seen.has(actual) ||
      (expected !== undefined && actual !== expected)
    ) {
      throw new ChannelError(
        'incompatible_session_isolation',
        'This agent routes OR3 chats into a shared or unexpected session, so two chats could share one memory.',
        ISOLATION_FIX,
      )
    }
    seen.add(actual)
  }
}

interface Enrollment {
  ownerId: string
  workspaceId: string
  pluginId: string
  expiresAt: number
  resolveSessionKey: ChannelSessionResolver | undefined
  previousBindingId: string | undefined
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function sameHash(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b)
}

/**
 * Host side of the Channel. The owner and workspace of every record come from
 * the locally created enrollment, never from anything the plugin sends.
 */
export class ChannelHostBridge {
  readonly #store: ChannelPersistencePort
  readonly #options: ChannelHostBridgeOptions
  readonly #now: () => number
  readonly #enrollments = new Map<string, Enrollment>()
  readonly #ports = new Map<string, ChannelReplyPort>()
  readonly #revoked = new Set<string>()
  /** Bindings whose new token has been used: the rotated-out one is finished. */
  readonly #rotationUsed = new Set<string>()
  readonly #rejections: ChannelRejection[] = []
  readonly #replies = new Map<string, Promise<ChannelReplyRecord>>()
  readonly #active = new Set<Promise<unknown>>()
  #mutations: Promise<unknown> = Promise.resolve()
  #closed = false

  constructor(options: ChannelHostBridgeOptions) {
    this.#options = options
    this.#store = options.persistence
    this.#now = options.now ?? Date.now
  }

  /**
   * Call only from a trusted local action by the host owner. The code is
   * single-use. Without a session resolver to probe, registration is refused.
   */
  createEnrollment(scope: {
    ownerId: string
    workspaceId: string
    pluginId: string
    resolveSessionKey?: ChannelSessionResolver
    /** A removed connection to the same agent. Keeping its ID keeps the agent's sessions, so its chats go on. */
    previousBindingId?: string
  }): { code: string; expiresAt: number } {
    this.#assertOpen()
    const code = randomBytes(24).toString('base64url')
    const enrollment = {
      ownerId: channelId(scope.ownerId, 'ownerId'),
      workspaceId: channelId(scope.workspaceId, 'workspaceId'),
      pluginId: channelId(scope.pluginId, 'pluginId'),
      expiresAt: this.#now() + ENROLLMENT_TTL_MS,
      resolveSessionKey: scope.resolveSessionKey,
      previousBindingId: scope.previousBindingId,
    }
    this.#enrollments.set(sha256(code), enrollment)
    return { code, expiresAt: enrollment.expiresAt }
  }

  registerPlugin(request: unknown): Promise<ChannelCredential> {
    return this.#track(async () => {
      const input = channelRecord(request, ['code', 'identity', 'capabilities'], 'registration')
      const hash = sha256(channelId(input.code, 'code'))
      const enrollment = this.#enrollments.get(hash)
      this.#enrollments.delete(hash)
      if (!enrollment || enrollment.expiresAt <= this.#now()) {
        throw new ChannelError('unauthorized', 'The enrollment code is unknown, used or expired')
      }
      const plugin = parseChannelIdentity(input.identity)
      if (plugin.pluginId !== enrollment.pluginId) {
        throw new ChannelError('scope_violation', 'This enrollment belongs to a different plugin')
      }
      const capabilities = parseChannelCapabilities(input.capabilities)
      const old = enrollment.previousBindingId ? await this.#store.getBinding(enrollment.previousBindingId) : undefined
      const previous = old?.revokedAt !== undefined && old.ownerId === enrollment.ownerId &&
        old.workspaceId === enrollment.workspaceId && old.plugin.pluginId === plugin.pluginId &&
        old.plugin.instanceId === plugin.instanceId && old.plugin.agentId === plugin.agentId ? old : undefined
      const bindingId = previous?.bindingId ?? `chb_${randomUUID()}`
      const authorizationGeneration = (previous?.authorizationGeneration ?? 0) + 1
      const token = this.#newToken(bindingId)
      const binding: ChannelBinding = {
        bindingId,
        ownerId: enrollment.ownerId,
        workspaceId: enrollment.workspaceId,
        plugin,
        capabilities,
        tokenHash: sha256(token),
        authorizationGeneration,
        createdAt: this.#now(),
      }
      // Proven before anything is committed: a declared session mode is not evidence.
      if (!enrollment.resolveSessionKey) {
        throw new ChannelError('incompatible_session_isolation', 'This agent\'s chat isolation could not be checked.', ISOLATION_FIX)
      }
      const expectedSessionKey = this.#options.expectedSessionKey
      await verifyChannelIsolation({
        resolveSessionKey: enrollment.resolveSessionKey,
        bindingId,
        expected: expectedSessionKey && ((conversationId) => expectedSessionKey(binding, conversationId)),
      })
      this.#assertOpen()
      await this.#mutate(async () => {
        await this.#store.saveBinding(binding, previous !== undefined)
        this.#revoked.delete(bindingId)
        this.#rotationUsed.delete(bindingId)
      })
      return { bindingId, token, authorizationGeneration }
    })
  }

  rotateCredential(bindingId: string): Promise<ChannelCredential> {
    return this.#track(() => this.#mutate(async () => {
      const binding = await this.#activeBinding(bindingId)
      const token = this.#newToken(bindingId)
      const authorizationGeneration = binding.authorizationGeneration + 1
      // If the last rotation never reached the plugin, keep the token it still holds.
      const unused = !this.#rotationUsed.has(bindingId) && (binding.previousTokenExpiresAt ?? 0) > this.#now()
      await this.#store.saveBinding({
        ...binding,
        tokenHash: sha256(token),
        previousTokenHash: unused ? binding.previousTokenHash! : binding.tokenHash,
        previousTokenExpiresAt: this.#now() + CHANNEL_TOKEN_OVERLAP_MS,
        authorizationGeneration,
      })
      this.#rotationUsed.delete(bindingId)
      return { bindingId, token, authorizationGeneration }
    }))
  }

  async authorizationGeneration(bindingId: string): Promise<number> {
    return (await this.#activeBinding(bindingId)).authorizationGeneration
  }

  /** Takes effect immediately. Stored history is kept for the owner. */
  revokeBinding(bindingId: string): Promise<void> {
    this.#revoked.add(bindingId)
    this.#ports.delete(bindingId)
    return this.#track(() => this.#mutate(async () => {
      const binding = await this.#store.getBinding(bindingId)
      if (!binding || binding.revokedAt !== undefined) return
      const { previousTokenHash: _hash, previousTokenExpiresAt: _expiry, ...rest } = binding
      await this.#store.saveBinding({
        ...rest,
        tokenHash: '',
        authorizationGeneration: binding.authorizationGeneration + 1,
        revokedAt: this.#now(),
      })
    }))
  }

  async attachReplyPort(bindingId: string, port: ChannelReplyPort): Promise<void> {
    this.#assertOpen()
    await this.#activeBinding(bindingId)
    this.#ports.set(bindingId, port)
  }

  detachReplyPort(bindingId: string): void {
    this.#ports.delete(bindingId)
  }

  /**
   * Call once the binding is committed as connected: deliveries are refused
   * before that. Never rejects, because the agent's own queue keeps retrying.
   */
  async flushPeerQueue(bindingId: string): Promise<void> {
    const port = this.#closed ? undefined : this.#ports.get(bindingId)
    try {
      await port?.flushQueue?.()
    } catch {
      this.#options.onWarning?.('flush_failed')
    }
  }

  /** Reject invalid tokens before reading a large body. Delivery checks again after the read. */
  async verifyCredential(token: string) {
    this.#assertOpen()
    await this.#authenticate(token)
  }

  /** Resolves only after the event is durable, so the caller may then acknowledge it. */
  deliverInbound(token: string, envelope: unknown): Promise<ChannelDeliveryAck> {
    return this.#track(async () => {
      const binding = await this.#authenticate(token)
      try {
        return await this.#accept(binding, envelope)
      } catch (error) {
        // Storage failures are retried by the plugin; refusals are final.
        if (error instanceof ChannelError && error.status < 500) this.#reject(binding.bindingId, error.code, envelope)
        throw error
      }
    })
  }

  /** Recent refusals for one connection, oldest first. */
  rejections(bindingId: string): ChannelRejection[] {
    return this.#rejections.filter((item) => item.bindingId === bindingId).map((item) => ({ ...item }))
  }

  /**
   * Claims the isolated session for a conversation the owner starts, before any
   * message exists in it. Idempotent for the same conversation.
   */
  openConversation(input: { bindingId: string; conversationId: string }): Promise<ChannelConversationRoute> {
    return this.#track(async () => {
      const binding = await this.#activeBinding(input.bindingId)
      const conversationId = channelId(input.conversationId, 'conversationId')
      const known = await this.#store.getConversationRoute(binding.bindingId, conversationId)
      const port = this.#ports.get(binding.bindingId) as (ChannelReplyPort & { resolveSessionKey?: ChannelSessionResolver }) | undefined
      if (!port?.resolveSessionKey) {
        if (known) return known
        throw new ChannelTransportError('The agent is offline; this chat could not be opened', false)
      }
      // Asked on every call: the agent's routing may have changed since the last one.
      let remoteSessionKey: string
      try {
        remoteSessionKey = await port.resolveSessionKey({ bindingId: binding.bindingId, conversationId })
      } catch (error) {
        // Asking for a session carries no message, so nothing can have been sent.
        if (error instanceof ChannelTransportError) throw new ChannelTransportError(error.message, false)
        throw error
      }
      this.#assertIsolated(binding, conversationId, remoteSessionKey)
      const { bindingId, ownerId, workspaceId } = binding
      const route = { bindingId, ownerId, workspaceId, conversationId, remoteSessionKey }
      if (await this.#store.claimConversationRoute(route) === 'conflict') {
        throw new ChannelError('session_isolation_violation', 'Two conversations cannot share an agent session')
      }
      return route
    })
  }

  async #accept(binding: ChannelBinding, envelope: unknown): Promise<ChannelDeliveryAck> {
    const event = parseChannelInboundEvent(envelope)
    const { bindingId, ownerId, workspaceId } = binding
    if (event.senderBindingId !== bindingId) {
      throw new ChannelError('scope_violation', 'The sender does not match this credential')
    }
    this.#assertIsolated(binding, event.conversationId, event.sessionKey)
    const route = { bindingId, ownerId, workspaceId, conversationId: event.conversationId, remoteSessionKey: event.sessionKey }
    if (await this.#store.claimConversationRoute(route) === 'conflict') {
      throw new ChannelError('session_isolation_violation', 'Two conversations cannot share an agent session')
    }
    const { replyToRequestId } = event
    if (replyToRequestId !== undefined) {
      // Only a request this connection really sent, answered in its own chat.
      const request = await this.#store.getReply(bindingId, replyToRequestId)
      if (request?.conversationId !== event.conversationId) throw this.#uncorrelated()
    }
    if (this.#revoked.has(bindingId)) throw new ChannelError('binding_revoked', 'This connection was removed')
    let result
    try {
      result = await this.#store.persistInboundEvent({
        ...event, bindingId, ownerId, workspaceId, receivedAt: this.#now(), trust: 'untrusted',
      })
    } catch (error) {
      // The turn predates a pause or reconnect. Retrying can never complete it.
      if (replyToRequestId !== undefined && error instanceof Error && /^(?:stale_authority|turn_unavailable)$/.test(error.message)) {
        throw this.#uncorrelated()
      }
      throw error
    }
    if (result.conflict) throw new ChannelError('event_id_conflict', 'This event ID was already used for different content')
    if (result.duplicate) return { eventId: event.eventId, status: 'duplicate' }
    if (!result.persisted) throw new ChannelError('persistence_failed', 'The message was not stored; retry it')
    await this.#notify(route, event.eventId)
    return { eventId: event.eventId, status: 'persisted' }
  }

  #uncorrelated(): ChannelError {
    return new ChannelError('reply_correlation_rejected', 'This answer does not match an open request in that conversation')
  }

  #assertIsolated(binding: ChannelBinding, conversationId: string, sessionKey: string): void {
    const expected = this.#options.expectedSessionKey?.(binding, conversationId)
    if (typeof sessionKey !== 'string' || !sessionKey || SHARED_SESSION.test(sessionKey) || (expected !== undefined && sessionKey !== expected)) {
      throw new ChannelError('session_isolation_violation', 'This conversation must use its own agent session')
    }
  }

  #reject(bindingId: string, code: string, envelope: unknown): void {
    const eventId = (envelope as { eventId?: unknown } | null)?.eventId
    this.#rejections.push({
      bindingId, code, at: this.#now(),
      ...(typeof eventId === 'string' ? { eventId: eventId.slice(0, 256) } : {}),
    })
    if (this.#rejections.length > MAX_REJECTIONS) this.#rejections.shift()
    this.#options.onWarning?.('delivery_rejected')
  }

  /**
   * Sends one user reply at most once. Repeating a requestId returns what is
   * known about it; only a reply that certainly never left can be sent again.
   */
  sendReply(input: ChannelDelivery): Promise<ChannelReplyOutcome> {
    return this.#track(async () => {
      const delivery = parseChannelReply(input)
      const { attachments, ...fields } = delivery
      const reply: StoredReply = { ...fields, ...(attachments && { attachments: attachments.map(fileInfo) }) }
      const binding = await this.#activeBinding(reply.bindingId)
      if (reply.authorizationGeneration !== binding.authorizationGeneration) {
        throw new ChannelError('stale_authorization', 'The connection changed. Review the message and send it again.')
      }
      assertOutboundChannelText(reply.text)
      const route = await this.#store.getConversationRoute(reply.bindingId, reply.conversationId)
      const target = reply.replyTargetEventId === undefined
        ? undefined
        : await this.#store.getInboundEvent(reply.bindingId, reply.replyTargetEventId)
      if (
        route?.remoteSessionKey !== reply.remoteSessionKey ||
        (reply.replyTargetEventId !== undefined &&
          (target?.conversationId !== reply.conversationId || target.sessionKey !== reply.remoteSessionKey))
      ) {
        throw new ChannelError('destination_mismatch', 'This reply does not belong to that conversation')
      }
      const key = JSON.stringify([reply.bindingId, reply.requestId])
      const running = this.#replies.get(key)
      if (running) return running.then((record) => replyOutcome(this.#sameReply(record, reply)))
      const operation = this.#dispatch(reply, delivery).finally(() => this.#replies.delete(key))
      this.#replies.set(key, operation)
      return operation.then(replyOutcome)
    })
  }

  getReply(bindingId: string, requestId: string): Promise<ChannelReplyRecord | undefined> {
    return this.#store.getReply(bindingId, requestId)
  }

  /** Asks the destination what happened. It never sends the reply again. */
  reconcileReply(bindingId: string, requestId: string): Promise<ChannelReplyOutcome | undefined> {
    return this.#track(async () => {
      const running = this.#replies.get(JSON.stringify([bindingId, requestId]))
      if (running) return running.then(replyOutcome)
      const record = await this.#store.getReply(bindingId, requestId)
      if (!record) return record
      if (record.state !== 'sending' && record.state !== 'uncertain') return replyOutcome(record)
      const binding = await this.#store.getBinding(bindingId)
      const port = binding && binding.revokedAt === undefined ? this.#ports.get(bindingId) : undefined
      let next: ChannelReplyRecord = { ...record, state: 'uncertain' }
      try {
        const found = await port?.lookupReply(bindingId, requestId)
        if (found?.status === 'accepted') next = { ...record, state: 'accepted', consumed: true }
        else if (found?.status === 'rejected') next = { ...record, state: 'rejected', errorCode: rejectionCode(found.code) }
      } catch {
        // Unreachable destination: the outcome stays unknown.
      }
      return replyOutcome(await this.#save(next))
    })
  }

  /** Run after a restart, once reply ports are attached. */
  async recover(): Promise<ChannelReplyRecord[]> {
    const recovered: ChannelReplyRecord[] = []
    for (const { bindingId } of await this.#store.listBindings()) {
      for (const record of await this.#store.listReplies(bindingId)) {
        if (record.state !== 'sending' && record.state !== 'uncertain') continue
        const result = await this.reconcileReply(bindingId, record.requestId)
        if (result) recovered.push(result)
      }
    }
    return recovered
  }

  /** Stops new work and waits for work in progress. Nothing is deleted. */
  async close(): Promise<void> {
    this.#closed = true
    while (this.#active.size) await Promise.allSettled([...this.#active])
    this.#ports.clear()
    this.#enrollments.clear()
  }

  async #dispatch(reply: StoredReply, delivery: ChannelDelivery): Promise<ChannelReplyRecord> {
    const now = this.#now()
    const { created, record } = await this.#store.createReply({
      ...reply, state: 'sending', consumed: false, createdAt: now, updatedAt: now,
    })
    if (!created) {
      this.#sameReply(record, reply)
      // Left in flight by a previous process: it may have arrived.
      if (record.state === 'sending') return this.#save({ ...record, state: 'uncertain' })
      if (record.state !== 'not_sent') return record
    }
    const { errorCode: _previous, ...base } = record
    const sending: ChannelReplyRecord = { ...base, ...reply, state: 'sending' }
    if (!created) await this.#save(sending)
    const port = this.#revoked.has(reply.bindingId) ? undefined : this.#ports.get(reply.bindingId)
    if (!port) return this.#save({ ...sending, state: 'not_sent', errorCode: 'agent_offline' })
    let next: ChannelReplyRecord
    try {
      // It came from another process, which may answer nothing.
      const result = (await port.deliverReply(delivery)) as ChannelReplyResult | undefined
      if (result?.status === 'accepted') next = { ...sending, state: 'accepted', consumed: true }
      else if (result?.status === 'rejected') next = { ...sending, state: 'rejected', errorCode: rejectionCode(result.code) }
      else next = { ...sending, state: 'uncertain' }
    } catch (error) {
      if (error instanceof ChannelError && error.code === 'privileged_command_blocked')
        return this.#save({ ...sending, state: 'rejected', errorCode: error.code })
      next = error instanceof ChannelTransportError && !error.sent
        ? { ...sending, state: 'not_sent', errorCode: 'agent_offline' }
        : { ...sending, state: 'uncertain' }
    }
    return this.#save(next)
  }

  #sameReply(record: ChannelReplyRecord, reply: StoredReply): ChannelReplyRecord {
    // A rotated credential must not turn an already recorded request into a new one.
    if (JSON.stringify(record.attachments) !== JSON.stringify(reply.attachments) ||
        REPLY_FIELDS.some((field) => field !== 'authorizationGeneration' && record[field] !== reply[field])) {
      throw new ChannelError('request_id_conflict', 'This request ID was already used for a different reply')
    }
    return record
  }

  async #save(record: ChannelReplyRecord): Promise<ChannelReplyRecord> {
    const next = { ...record, updatedAt: this.#now() }
    await this.#store.updateReply(next)
    return next
  }

  async #notify(route: Parameters<ChannelNotificationPort['listTargets']>[0], eventId: string): Promise<void> {
    const port = this.#options.notifications
    if (!port) return
    // The message is already durable; a notification failure must not undo the ack.
    try {
      const sent = new Set<string>()
      for (const { deviceId, muted } of await port.listTargets(route)) {
        if (muted || sent.has(deviceId)) continue
        sent.add(deviceId)
        try {
          await port.notify(deviceId, { kind: 'channel_message', bindingId: route.bindingId, conversationId: route.conversationId, eventId })
        } catch {
          this.#options.onWarning?.('notification_failed')
        }
      }
    } catch {
      this.#options.onWarning?.('notification_failed')
    }
  }

  #newToken(bindingId: string): string {
    return `or3ch.${bindingId}.${randomBytes(32).toString('base64url')}`
  }

  async #authenticate(token: string): Promise<ChannelBinding> {
    const bindingId = typeof token === 'string' ? token.split('.')[1] : undefined
    const binding = bindingId ? await this.#store.getBinding(bindingId) : undefined
    if (binding && binding.revokedAt === undefined && !this.#revoked.has(binding.bindingId)) {
      const hash = sha256(token)
      if (sameHash(hash, binding.tokenHash)) {
        this.#rotationUsed.add(binding.bindingId)
        return binding
      }
      if (
        !this.#rotationUsed.has(binding.bindingId) &&
        (binding.previousTokenExpiresAt ?? 0) > this.#now() &&
        sameHash(hash, binding.previousTokenHash ?? '')
      ) return binding
    }
    throw new ChannelError('unauthorized', 'This channel credential is not valid')
  }

  async #activeBinding(bindingId: string): Promise<ChannelBinding> {
    const binding = await this.#store.getBinding(bindingId)
    if (!binding || binding.revokedAt !== undefined || this.#revoked.has(bindingId)) {
      throw new ChannelError('binding_revoked', 'This connection was removed')
    }
    return binding
  }

  #mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#mutations.then(operation)
    this.#mutations = result.catch(() => undefined)
    return result
  }

  #assertOpen(): void {
    if (this.#closed) throw new ChannelError('bridge_closed', 'The connector is shutting down')
  }

  async #track<T>(operation: () => Promise<T>): Promise<T> {
    this.#assertOpen()
    const result = operation()
    this.#active.add(result)
    try {
      return await result
    } finally {
      this.#active.delete(result)
    }
  }
}
