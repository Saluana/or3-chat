/**
 * Reference implementation of ChannelPersistencePort semantics. It is only as
 * durable as `onChange`; production hosts must supply protected, encrypted,
 * transactional storage.
 */
import { createHash } from 'node:crypto'
import type {
  ChannelBinding,
  ChannelConversationRoute,
  ChannelPersistencePort,
  ChannelReplyRecord,
  PersistedChannelEvent,
} from './channel-contract.ts'

export interface ChannelPersistenceSnapshot {
  bindings: ChannelBinding[]
  routes: ChannelConversationRoute[]
  events: PersistedChannelEvent[]
  replies: ChannelReplyRecord[]
}

const key = (...parts: string[]) => JSON.stringify(parts)
const digest = (event: PersistedChannelEvent) =>
  createHash('sha256')
    .update(key(event.conversationId, event.sessionKey, event.content.text, event.replyToRequestId ?? '', event.turnOutcome ?? '', JSON.stringify(event.media ?? [])))
    .digest('hex')

export class MemoryChannelPersistence implements ChannelPersistencePort {
  readonly #bindings = new Map<string, ChannelBinding>()
  readonly #routes = new Map<string, ChannelConversationRoute>()
  readonly #events = new Map<string, PersistedChannelEvent>()
  readonly #replies = new Map<string, ChannelReplyRecord>()
  readonly #onChange: (snapshot: ChannelPersistenceSnapshot) => void

  constructor(initial?: ChannelPersistenceSnapshot, onChange: (snapshot: ChannelPersistenceSnapshot) => void = () => {}) {
    for (const item of initial?.bindings ?? []) this.#bindings.set(item.bindingId, structuredClone(item))
    for (const item of initial?.routes ?? []) this.#routes.set(key(item.bindingId, item.conversationId), structuredClone(item))
    for (const item of initial?.events ?? []) this.#events.set(key(item.bindingId, item.eventId), structuredClone(item))
    for (const item of initial?.replies ?? []) this.#replies.set(key(item.bindingId, item.requestId), structuredClone(item))
    this.#onChange = onChange
  }

  snapshot(): ChannelPersistenceSnapshot {
    return structuredClone({
      bindings: [...this.#bindings.values()],
      routes: [...this.#routes.values()],
      events: [...this.#events.values()],
      replies: [...this.#replies.values()],
    })
  }

  /** A failed durable write must leave no in-memory trace behind. */
  #put<T>(map: Map<string, T>, id: string, value: T): void {
    const previous = map.get(id)
    map.set(id, structuredClone(value))
    try {
      this.#onChange(this.snapshot())
    } catch (error) {
      if (previous === undefined) map.delete(id)
      else map.set(id, previous)
      throw error
    }
  }

  async saveBinding(binding: ChannelBinding) {
    this.#put(this.#bindings, binding.bindingId, binding)
  }
  async getBinding(bindingId: string) {
    return structuredClone(this.#bindings.get(bindingId))
  }
  async listBindings() {
    return structuredClone([...this.#bindings.values()])
  }

  async claimConversationRoute(route: ChannelConversationRoute) {
    const id = key(route.bindingId, route.conversationId)
    const existing = this.#routes.get(id)
    if (existing) return existing.remoteSessionKey === route.remoteSessionKey ? 'matched' : 'conflict'
    if ([...this.#routes.values()].some((item) => item.remoteSessionKey === route.remoteSessionKey)) return 'conflict'
    this.#put(this.#routes, id, route)
    return 'claimed'
  }
  async getConversationRoute(bindingId: string, conversationId: string) {
    return structuredClone(this.#routes.get(key(bindingId, conversationId)))
  }

  async persistInboundEvent(event: PersistedChannelEvent) {
    const id = key(event.bindingId, event.eventId)
    const existing = this.#events.get(id)
    if (existing) {
      const same = digest(existing) === digest(event)
      return { persisted: false, duplicate: same, conflict: !same }
    }
    this.#put(this.#events, id, event)
    return { persisted: true, duplicate: false }
  }
  async getInboundEvent(bindingId: string, eventId: string) {
    return structuredClone(this.#events.get(key(bindingId, eventId)))
  }

  async createReply(record: ChannelReplyRecord) {
    const id = key(record.bindingId, record.requestId)
    const existing = this.#replies.get(id)
    if (existing) return { created: false, record: structuredClone(existing) }
    this.#put(this.#replies, id, record)
    return { created: true, record: structuredClone(record) }
  }
  async updateReply(record: ChannelReplyRecord) {
    this.#put(this.#replies, key(record.bindingId, record.requestId), record)
  }
  async getReply(bindingId: string, requestId: string) {
    return structuredClone(this.#replies.get(key(bindingId, requestId)))
  }
  async listReplies(bindingId: string) {
    return structuredClone([...this.#replies.values()].filter((item) => item.bindingId === bindingId))
  }
}
