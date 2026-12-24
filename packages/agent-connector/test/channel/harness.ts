/**
 * Real host adapter and real plugin helper, joined in process. Only OpenClaw's
 * transcript store and model are fakes. Host and plugin state live in files, so
 * a "restart" really reloads from disk.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MemoryChannelPersistence,
  OpenClawChannelAdapter,
} from '../../src/adapters/channel/index.ts'
import type {
  ChannelInboundEvent,
  ChannelNotice,
  ChannelPersistenceSnapshot,
  OpenClawChannelPeer,
} from '../../src/adapters/channel/index.ts'

interface TestPeer extends OpenClawChannelPeer {
  enqueueBriefing(input: Record<string, unknown>): Promise<{ eventId: string; status: string }>
  enqueueAnswer(input: Record<string, unknown>): Promise<unknown>
  flush(): Promise<{ delivered: number; pending: number }>
  pending(): unknown[]
}

// The sibling plugin is plain JS. Describe only the methods exercised here.
export const plugin = await import(new URL('../../../openclaw-or3/src/channel-contract.js', import.meta.url).href) as {
  or3ChannelSessionKey(agentId: string, bindingId: string, conversationId: string): string
  createFileChannelStore(file: string): unknown
  createOr3Channel(options: Record<string, unknown>): TestPeer
  guardOutboundChannelText(text: string): unknown
  commandWords(text: string): string[]
  createHttpChannelTransport(options: { baseUrl: string }): {
    deliver(event: ChannelInboundEvent, token: string): Promise<unknown>
  }
}

export const NORTH = 'conv-north-beach'
export const PINE = 'conv-pine-street'
export const QUESTION = 'Which invoice is oldest?'

const MONTHS: Record<string, number> = { Jan: 1, Feb: 2, Mar: 3 }

/** Answers only from the text it is given, as a model with that context would. */
export function oldestInvoice(context: string[]): string {
  const found = context.flatMap((text) =>
    [...text.matchAll(/#([A-Z]{2}-\d+) from (Jan|Feb|Mar) (\d+)/g)].map((m) => ({
      id: m[1]!,
      day: MONTHS[m[2]!]! * 100 + Number(m[3]),
    })))
  found.sort((a, b) => a.day - b.day)
  return found.length ? `The oldest invoice is #${found[0]!.id}.` : 'I do not have any invoices.'
}

export interface TranscriptEntry { eventId?: string; role: string; text: string }

export class FakeOpenClaw {
  readonly sessions = new Map<string, TranscriptEntry[]>()
  readonly dispatches: { sessionKey: string; message: string; idempotencyKey: string; suppressCommandInterpretation: boolean }[] = []
  failDispatch = false
  onAnswer: ((sessionKey: string, requestId: string, text: string) => Promise<unknown>) | undefined

  resolveSessionKey = async (input: { agentId: string; bindingId: string; conversationId: string }): Promise<string> =>
    plugin.or3ChannelSessionKey(input.agentId, input.bindingId, input.conversationId)

  transcript = {
    has: async (sessionKey: string, eventId: string) =>
      (this.sessions.get(sessionKey) ?? []).some((entry) => entry.eventId === eventId),
    append: async (sessionKey: string, entry: TranscriptEntry) => {
      this.sessions.set(sessionKey, [...(this.sessions.get(sessionKey) ?? []), entry])
    },
  }

  dispatch = async (params: FakeOpenClaw['dispatches'][number]) => {
    this.dispatches.push(params)
    const session = this.sessions.get(params.sessionKey) ?? []
    session.push({ role: 'user', text: params.message })
    this.sessions.set(params.sessionKey, session)
    if (this.failDispatch) throw new Error('gateway closed mid-request')
    const text = oldestInvoice(session.filter((entry) => entry.role === 'assistant').map((entry) => entry.text))
    session.push({ role: 'assistant', text })
    await this.onAnswer?.(params.sessionKey, params.idempotencyKey, text)
    return { runId: `run-${params.idempotencyKey}` }
  }
}

export interface WorldOptions {
  devices?: Array<{ deviceId: string; muted: boolean }>
}

export async function createWorld(options: WorldOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'or3-channel-'))
  const hostFile = join(directory, 'host.json')
  const pluginFile = join(directory, 'plugin.json')
  const openclaw = new FakeOpenClaw()
  const devices = options.devices ?? [
    { deviceId: 'laptop', muted: false },
    { deviceId: 'phone', muted: false },
    { deviceId: 'tablet', muted: true },
  ]
  const notices: Array<{ deviceId: string; notice: ChannelNotice }> = []
  const sent: ChannelInboundEvent[] = []
  const lostAcks = new Set<string>()
  const faults = { failHostWrite: false }

  const readHost = (): ChannelPersistenceSnapshot | undefined => {
    try {
      return JSON.parse(readFileSync(hostFile, 'utf8'))
    } catch {
      return undefined
    }
  }

  const world = {
    directory,
    openclaw,
    notices,
    sent,
    lostAcks,
    faults,
    persistence: undefined as unknown as MemoryChannelPersistence,
    adapter: undefined as unknown as OpenClawChannelAdapter,
    peer: undefined as unknown as TestPeer,
    credential: undefined as unknown as { bindingId: string; token: string; authorizationGeneration: number },

    startHost() {
      this.persistence = new MemoryChannelPersistence(readHost(), (snapshot) => {
        if (faults.failHostWrite) throw new Error('disk full')
        writeFileSync(hostFile, JSON.stringify(snapshot))
      })
      this.adapter = new OpenClawChannelAdapter({
        persistence: this.persistence,
        notifications: {
          listTargets: async () => devices,
          notify: async (deviceId, notice) => { notices.push({ deviceId, notice }) },
        },
      })
    },

    startPlugin(overrides: Record<string, unknown> = {}) {
      this.peer = plugin.createOr3Channel({
        config: { agentId: 'main', sessionMode: 'per-conversation' },
        identity: { pluginId: 'or3-channel', instanceId: 'office-mac' },
        store: plugin.createFileChannelStore(pluginFile),
        openclaw,
        transport: {
          deliver: async (envelope: ChannelInboundEvent, token: string) => {
            sent.push(structuredClone(envelope))
            const ack = await this.adapter.bridge.deliverInbound(token, envelope)
            if (lostAcks.delete(envelope.eventId)) throw new Error('connection reset before ack')
            return ack
          },
        },
        ...overrides,
      })
      return this.peer
    },

    async connect(ownerId = 'owner-ana', workspaceId = 'ws-books') {
      this.credential = await this.adapter.connect({ ownerId, workspaceId, peer: this.peer })
      return this.credential
    },

    async restart() {
      await this.adapter.close()
      this.startHost()
      this.startPlugin()
      const binding = await this.persistence.getBinding(this.credential.bindingId)
      await this.adapter.reconnect(binding!, this.peer)
      await this.adapter.bridge.recover()
    },

    briefing(conversationId: string, text: string, extra: Record<string, unknown> = {}) {
      return this.peer.enqueueBriefing({
        jobId: 'daily-briefing',
        runId: '2026-12-22',
        timestamp: Date.UTC(2026, 11, 22, 7, 0),
        announce: { channel: 'or3', agentId: 'main', conversationId },
        text,
        ...extra,
      })
    },

    events(conversationId: string) {
      return this.persistence.snapshot().events.filter((event) => event.conversationId === conversationId)
    },

    async reply(conversationId: string, requestId: string, replyTargetEventId: string, text: string) {
      const route = await this.persistence.getConversationRoute(this.credential.bindingId, conversationId)
      const binding = await this.persistence.getBinding(this.credential.bindingId)
      return this.adapter.sendReply({
        bindingId: this.credential.bindingId,
        requestId,
        conversationId,
        replyTargetEventId,
        remoteSessionKey: route!.remoteSessionKey,
        authorizationGeneration: binding!.authorizationGeneration,
        text,
      })
    },

    async dispose() {
      await this.adapter.close()
      rmSync(directory, { recursive: true, force: true })
    },
  }
  world.startHost()
  world.startPlugin()
  return world
}
