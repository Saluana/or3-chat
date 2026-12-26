/**
 * Connects the host bridge to the OR3 OpenClaw channel plugin
 * (`@or3/openclaw/channel`). OpenClaw's DM scopes separate senders, not chats,
 * so each conversation gets an explicit session key that the host re-derives
 * and checks. Nothing the plugin declares about isolation is taken on trust.
 */
import { createHash, randomUUID } from 'node:crypto'
import { channelAnswers, parseChannelApprovals, parseChannelQuestions } from './channel-approvals.ts'
import type { AgentAnswers, AgentQuestionField } from '../../contracts/index.ts'
import { CHANNEL_ATTACHMENTS } from '../../catalog/reviewed-catalog.ts'
import { parseChannelCatalog, parseChannelEvents } from './channel-updates.ts'
import { ChannelError, ChannelTransportError, parseChannelCapabilities, parseChannelIdentity } from './channel-contract.ts'
import type {
  ChannelBinding,
  ChannelCapabilities,
  ChannelCredential,
  ChannelPluginIdentity,
  ChannelDelivery,
  ChannelReplyPort,
} from './channel-contract.ts'
import { ChannelHostBridge, verifyChannelIsolation } from './channel-host-bridge.ts'
import type { ChannelHostBridgeOptions } from './channel-host-bridge.ts'

interface Request { bindingId: string; requestId: string }
interface Authorized { bindingId: string; authorizationGeneration: number }
interface Settings { conversationId: string; modelId?: string; effortId?: string }
interface Answer { questionId: string; answers: Record<string, string[]> | null }
type Decision = { status: 'accepted' | 'rejected' }

export interface OpenClawChannelPeer extends ChannelReplyPort {
  describe(input?: { features: string[] }): Promise<{
    identity: ChannelPluginIdentity
    capabilities: ChannelCapabilities
    /** Generation of the credential the plugin currently holds, when it reports one. */
    credential?: { bindingId: string; authorizationGeneration: number } | undefined
    /** The plugin can pass on permission requests. Absent from older ones. */
    approvals?: boolean
    features?: string[]
  }>
  /** The session OpenClaw would actually use to answer this conversation. */
  resolveSessionKey(input: { bindingId: string; conversationId: string }): Promise<string>
  applyCredential(credential: ChannelCredential): Promise<void>
  /** Queue state on the agent side: identifiers and codes only. */
  diagnostics?(): Promise<ChannelPeerDiagnostics>
  /** Permission requests raised by the reply to this request. */
  pendingApprovals?(input: Request, signal?: AbortSignal): Promise<{ approvals: unknown; questions?: unknown }>
  events?(input: Request & { after: number }, signal: AbortSignal): Promise<unknown>
  stop?(input: Request & Authorized): Promise<{ status: 'stopped' | 'not_running' }>
  settings?(input: Authorized & Settings): Promise<unknown>
  answer?(input: Request & Authorized & Answer): Promise<Decision>
  decideApproval?(input: ChannelApprovalDecision): Promise<{ status: 'accepted' | 'rejected' }>
}

export interface ChannelApprovalDecision {
  bindingId: string
  requestId: string
  approvalId: string
  decision: 'allow-once' | 'deny'
  authorizationGeneration: number
}

export interface ChannelPeerDiagnostics {
  pending: number
  rejected: Array<{ eventId: string; conversationId: string; code: string }>
  lastError?: string
}

export function openClawChannelSessionKey(agentId: string, bindingId: string, conversationId: string): string {
  const digest = createHash('sha256').update(JSON.stringify([bindingId, conversationId]), 'utf8').digest('hex')
  return `agent:${agentId}:or3:direct:${digest}`
}

const CREDENTIAL_ATTEMPTS = 3

export class OpenClawChannelAdapter {
  readonly bridge: ChannelHostBridge
  readonly #peers = new Map<string, OpenClawChannelPeer>()
  readonly #features = new Map<string, Set<string>>()

  constructor(options: Omit<ChannelHostBridgeOptions, 'expectedSessionKey'>) {
    this.bridge = new ChannelHostBridge({
      ...options,
      expectedSessionKey: (binding, conversationId) =>
        openClawChannelSessionKey(binding.plugin.agentId, binding.bindingId, conversationId),
    })
  }

  /** Call from a trusted local action by the owner of this computer. */
  async connect(input: {
    ownerId: string; workspaceId: string; peer: OpenClawChannelPeer; expectedAgentId?: string; previousBindingId?: string
  }): Promise<ChannelCredential> {
    const described = await input.peer.describe({ features: ['media'] })
    const identity = parseChannelIdentity(described.identity)
    if (input.expectedAgentId !== undefined && identity.agentId !== input.expectedAgentId) {
      throw new Error('agent_offline')
    }
    const capabilities = parseChannelCapabilities(described.capabilities)
    // The bridge probes this resolver with two chats before it commits anything.
    const { code } = this.bridge.createEnrollment({
      ownerId: input.ownerId,
      workspaceId: input.workspaceId,
      pluginId: identity.pluginId,
      resolveSessionKey: (probe) => input.peer.resolveSessionKey(probe),
      previousBindingId: input.previousBindingId,
    })
    const credential = await this.bridge.registerPlugin({ code, identity, capabilities })
    try {
      await input.peer.applyCredential(credential)
      await this.bridge.attachReplyPort(credential.bindingId, input.peer)
    } catch (error) {
      await this.bridge.revokeBinding(credential.bindingId)
      throw error
    }
    this.#attached(credential.bindingId, input.peer, described)
    return credential
  }

  /** Re-verifies routing after a restart: the agent's configuration may have changed. */
  async reconnect(
    binding: Pick<ChannelBinding, 'bindingId' | 'plugin'>,
    peer: OpenClawChannelPeer,
    expectedAgentId?: string,
  ) {
    // No replies leave until this check passes, even if a port was attached before.
    this.detach(binding.bindingId)
    if (expectedAgentId !== undefined && binding.plugin.agentId !== expectedAgentId) throw new Error('agent_offline')
    const described = await peer.describe({ features: ['media'] })
    const identity = parseChannelIdentity(described.identity)
    const capabilities = parseChannelCapabilities(described.capabilities)
    const { pluginId, instanceId, agentId } = binding.plugin
    if (identity.pluginId !== pluginId || identity.instanceId !== instanceId || identity.agentId !== agentId) {
      throw new ChannelError('scope_violation', 'This is not the agent that was connected')
    }
    await verifyChannelIsolation({
      resolveSessionKey: (probe) => peer.resolveSessionKey(probe),
      bindingId: binding.bindingId,
      expected: (conversationId) => openClawChannelSessionKey(agentId, binding.bindingId, conversationId),
    })
    await this.bridge.attachReplyPort(binding.bindingId, peer)
    this.#attached(binding.bindingId, peer, described)
    // A rotation that never reached the plugin is repaired with a new credential.
    const held = described.credential
    if (held && held.bindingId === binding.bindingId && Number.isSafeInteger(held.authorizationGeneration)) {
      const current = await this.bridge.authorizationGeneration(binding.bindingId)
      if (held.authorizationGeneration < current) await this.rotate(binding.bindingId, peer)
    }
    return capabilities
  }

  /**
   * The old token keeps working briefly, so a transport failure here can be
   * retried. `reconnect` repairs a plugin that missed every attempt.
   */
  async rotate(bindingId: string, peer: OpenClawChannelPeer): Promise<ChannelCredential> {
    const credential = await this.bridge.rotateCredential(bindingId)
    for (let attempt = 1; ; attempt++) {
      try {
        await peer.applyCredential(credential)
        return credential
      } catch (error) {
        if (attempt >= CREDENTIAL_ATTEMPTS) throw error
        await new Promise((resolve) => setTimeout(resolve, 100 * attempt))
      }
    }
  }

  /**
   * For a chat the owner starts. Use the returned session key in `sendReply`
   * with no `replyTargetEventId`. Without an ID a fresh conversation is made.
   */
  openConversation(input: { bindingId: string; conversationId?: string }) {
    return this.bridge.openConversation({
      bindingId: input.bindingId,
      conversationId: input.conversationId ?? `or3-${randomUUID()}`,
    })
  }

  #attached(bindingId: string, peer: OpenClawChannelPeer, described: Awaited<ReturnType<OpenClawChannelPeer['describe']>>) {
    const features = new Set<string>()
    const list = Array.isArray(described.features) ? described.features : []
    for (const name of ['live', 'stop', 'settings', 'attachments', 'questions']) {
      if (list.includes(name)) features.add(name)
    }
    if (described.approvals === true && peer.pendingApprovals && peer.decideApproval) features.add('approvals')
    this.#features.set(bindingId, features)
    this.#peers.set(bindingId, peer)
  }

  detach(bindingId: string) {
    this.bridge.detachReplyPort(bindingId)
    this.#peers.delete(bindingId)
    this.#features.delete(bindingId)
  }

  supportsApprovals(bindingId: string) {
    return this.#features.get(bindingId)?.has('approvals') ?? false
  }

  capabilities(bindingId: string) {
    const features = this.#features.get(bindingId) ?? new Set<string>()
    return {
      approvals: features.has('approvals'), streaming: features.has('live'), cancellation: features.has('stop'),
      modelSelection: features.has('settings'), questions: features.has('questions'),
      attachments: features.has('attachments') ? CHANNEL_ATTACHMENTS : { supported: false },
    }
  }

  async pendingPrompts(bindingId: string, requestId: string, signal?: AbortSignal) {
    const found = await this.#peers.get(bindingId)?.pendingApprovals?.({ bindingId, requestId }, signal)
    if (!found || !Array.isArray(found.approvals)) throw new ChannelError('invalid_request', 'Invalid prompt list')
    return {
      approvals: this.supportsApprovals(bindingId) ? parseChannelApprovals(found.approvals) : [],
      questions: this.capabilities(bindingId).questions ? parseChannelQuestions(found.questions) : [],
    }
  }

  async pendingApprovals(bindingId: string, requestId: string) {
    return (await this.pendingPrompts(bindingId, requestId)).approvals
  }

  async events(bindingId: string, requestId: string, after: number, signal: AbortSignal) {
    const peer = this.#peers.get(bindingId)
    if (!peer?.events || !this.capabilities(bindingId).streaming) return
    return parseChannelEvents(await peer.events({ bindingId, requestId, after }, signal), after)
  }

  async settings(bindingId: string, settings: Settings, requireCurrent: () => void) {
    const authorizationGeneration = await this.bridge.authorizationGeneration(bindingId)
    requireCurrent()
    const peer = this.#peers.get(bindingId)
    if (!peer?.settings || !this.capabilities(bindingId).modelSelection) throw new Error('agent_offline')
    const { conversationId, modelId, effortId } = settings
    const result = await peer.settings({ bindingId, authorizationGeneration, conversationId,
      ...(modelId !== undefined && { modelId }), ...(effortId !== undefined && { effortId }) })
    requireCurrent()
    return parseChannelCatalog(result)
  }

  async stop(bindingId: string, requestId: string, requireCurrent: () => void) {
    const authorizationGeneration = await this.bridge.authorizationGeneration(bindingId)
    requireCurrent()
    const peer = this.#peers.get(bindingId)
    if (!peer?.stop || !this.capabilities(bindingId).cancellation) return false
    return (await peer.stop({ bindingId, requestId, authorizationGeneration })).status === 'stopped'
  }

  async answer(bindingId: string, requestId: string, questionId: string, form?: AgentQuestionField[],
    answers?: AgentAnswers, requireCurrent?: () => void) {
    const authorizationGeneration = await this.bridge.authorizationGeneration(bindingId)
    requireCurrent?.()
    const peer = this.#peers.get(bindingId)
    if (!peer?.answer || !this.capabilities(bindingId).questions) return false
    const result = await peer.answer({ bindingId, requestId, questionId, authorizationGeneration,
      answers: form && answers ? channelAnswers(form, answers) : null })
    return result.status === 'accepted'
  }

  /** False when the agent no longer waits for this. A transport failure throws. */
  async decideApproval(input: Omit<ChannelApprovalDecision, 'authorizationGeneration'>, requireCurrent?: () => void): Promise<boolean> {
    const peer = this.#peers.get(input.bindingId)
    if (!peer?.decideApproval || !this.supportsApprovals(input.bindingId)) return false
    const authorizationGeneration = await this.bridge.authorizationGeneration(input.bindingId)
    requireCurrent?.()
    if (input.decision !== 'deny' && this.#peers.get(input.bindingId) !== peer) return false
    try {
      return (await peer.decideApproval({ ...input, authorizationGeneration })).status === 'accepted'
    } catch (error) {
      if (error instanceof ChannelTransportError && !error.sent) return false
      throw error
    }
  }

  /** Refused deliveries and replies on both sides, for connection status. */
  async diagnostics(bindingId: string) {
    let plugin: ChannelPeerDiagnostics | undefined
    let reachable = false
    try {
      plugin = await this.#peers.get(bindingId)?.diagnostics?.()
      reachable = plugin !== undefined
    } catch {
      // Unreachable plugin: the host's own record is still useful.
    }
    return { rejected: this.bridge.rejections(bindingId), plugin, reachable }
  }

  revoke(bindingId: string) {
    this.detach(bindingId)
    return this.bridge.revokeBinding(bindingId)
  }

  sendReply(reply: ChannelDelivery) {
    return this.bridge.sendReply(reply)
  }

  /** For "Check result": asks the agent what happened and never sends again. */
  reconcileReply(bindingId: string, requestId: string) {
    return this.bridge.reconcileReply(bindingId, requestId)
  }

  /** Call right after the binding is committed as connected. */
  flushPeerQueue(bindingId: string) {
    return this.bridge.flushPeerQueue(bindingId)
  }

  close() {
    this.#features.clear()
    this.#peers.clear()
    return this.bridge.close()
  }
}
