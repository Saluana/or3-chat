/**
 * Connects the host bridge to the OR3 OpenClaw channel plugin
 * (`@or3/openclaw/channel`). OpenClaw's DM scopes separate senders, not chats,
 * so each conversation gets an explicit session key that the host re-derives
 * and checks. Nothing the plugin declares about isolation is taken on trust.
 */
import { createHash, randomUUID } from 'node:crypto'
import { ChannelError, parseChannelCapabilities, parseChannelIdentity } from './channel-contract.ts'
import type {
  ChannelBinding,
  ChannelCapabilities,
  ChannelCredential,
  ChannelPluginIdentity,
  ChannelReply,
  ChannelReplyPort,
} from './channel-contract.ts'
import { ChannelHostBridge, verifyChannelIsolation } from './channel-host-bridge.ts'
import type { ChannelHostBridgeOptions } from './channel-host-bridge.ts'

export interface OpenClawChannelPeer extends ChannelReplyPort {
  describe(): Promise<{
    identity: ChannelPluginIdentity
    capabilities: ChannelCapabilities
    /** Generation of the credential the plugin currently holds, when it reports one. */
    credential?: { bindingId: string; authorizationGeneration: number } | undefined
  }>
  /** The session OpenClaw would actually use to answer this conversation. */
  resolveSessionKey(input: { bindingId: string; conversationId: string }): Promise<string>
  applyCredential(credential: ChannelCredential): Promise<void>
  /** Queue state on the agent side: identifiers and codes only. */
  diagnostics?(): Promise<ChannelPeerDiagnostics>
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

  constructor(options: Omit<ChannelHostBridgeOptions, 'expectedSessionKey'>) {
    this.bridge = new ChannelHostBridge({
      ...options,
      expectedSessionKey: (binding, conversationId) =>
        openClawChannelSessionKey(binding.plugin.agentId, binding.bindingId, conversationId),
    })
  }

  /** Call from a trusted local action by the owner of this computer. */
  async connect(input: { ownerId: string; workspaceId: string; peer: OpenClawChannelPeer }): Promise<ChannelCredential> {
    const described = await input.peer.describe()
    const identity = parseChannelIdentity(described.identity)
    const capabilities = parseChannelCapabilities(described.capabilities)
    // The bridge probes this resolver with two chats before it commits anything.
    const { code } = this.bridge.createEnrollment({
      ownerId: input.ownerId,
      workspaceId: input.workspaceId,
      pluginId: identity.pluginId,
      resolveSessionKey: (probe) => input.peer.resolveSessionKey(probe),
    })
    const credential = await this.bridge.registerPlugin({ code, identity, capabilities })
    try {
      await input.peer.applyCredential(credential)
      await this.bridge.attachReplyPort(credential.bindingId, input.peer)
    } catch (error) {
      await this.bridge.revokeBinding(credential.bindingId)
      throw error
    }
    this.#peers.set(credential.bindingId, input.peer)
    return credential
  }

  /** Re-verifies routing after a restart: the agent's configuration may have changed. */
  async reconnect(
    binding: Pick<ChannelBinding, 'bindingId' | 'plugin'>,
    peer: OpenClawChannelPeer,
  ): Promise<void> {
    // No replies leave until this check passes, even if a port was attached before.
    this.bridge.detachReplyPort(binding.bindingId)
    this.#peers.delete(binding.bindingId)
    const described = await peer.describe()
    const identity = parseChannelIdentity(described.identity)
    parseChannelCapabilities(described.capabilities)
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
    this.#peers.set(binding.bindingId, peer)
    // A rotation that never reached the plugin is repaired with a new credential.
    const held = described.credential
    if (held && held.bindingId === binding.bindingId) {
      const current = await this.bridge.authorizationGeneration(binding.bindingId)
      if (held.authorizationGeneration < current) await this.rotate(binding.bindingId, peer)
    }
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
    this.#peers.delete(bindingId)
    return this.bridge.revokeBinding(bindingId)
  }

  sendReply(reply: ChannelReply) {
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
    this.#peers.clear()
    return this.bridge.close()
  }
}
