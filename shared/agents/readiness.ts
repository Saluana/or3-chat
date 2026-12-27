/** Send readiness for agent threads. No OR3 model is ever involved. */
import { agentName } from './names';
import type { AgentBinding, AgentCapabilities, AgentTurn } from './types';

/**
 * Availability of new conversations.
 * The owner can start one with a launched agent or an OpenClaw
 * channel, unless the connector says this binding can't. Controls stay disabled
 * until the agent is connected.
 */
export function supportsNewSession(binding: AgentBinding): boolean {
    return binding.supportsNewSession !== false;
}

/** The agent offers its own models, effort levels and commands. A channel agent needs a recent plugin for that. */
export function supportsAgentSettings(binding: AgentBinding | undefined): boolean {
    return !!binding && (binding.protocol === 'acp' || binding.capabilities.modelSelection);
}

export type AgentSendBlockReason =
    | 'not_connected'
    | 'offline'
    | 'paused'
    | 'sign_in'
    | 'busy';

export interface AgentSendReadiness {
    ready: boolean;
    reason?: AgentSendBlockReason;
    message?: string;
}

export interface AgentReadinessInput {
    /** The trusted client's link to the connector on this computer. */
    linked: boolean;
    binding?: AgentBinding;
    hostPaused?: boolean;
    activeTurn?: AgentTurn;
}

export function evaluateAgentSendReadiness(input: AgentReadinessInput): AgentSendReadiness {
    const { binding } = input;
    if (!binding) {
        return { ready: false, reason: 'not_connected', message: 'This agent isn’t connected here.' };
    }
    const name = agentName(binding);
    if (!input.linked) {
        return { ready: false, reason: 'offline', message: `${binding.hostName} isn’t reachable. Your draft is kept.` };
    }
    if (input.hostPaused || binding.status === 'paused') {
        return { ready: false, reason: 'paused', message: `${name} is paused. Resume to send.` };
    }
    if (binding.status === 'needs_auth') {
        return { ready: false, reason: 'sign_in', message: `Sign in again on ${binding.hostName} to send.` };
    }
    if (binding.status === 'disconnected') {
        return { ready: false, reason: 'not_connected', message: `${name} is disconnected.` };
    }
    if (binding.status !== 'connected') {
        return { ready: false, reason: 'offline', message: `${name} isn’t online yet. Your draft is kept.` };
    }
    const state = input.activeTurn?.state;
    if (state === 'stored' || state === 'dispatched' || state === 'agent_accepted') {
        return { ready: false, reason: 'busy', message: `${name} is still working.` };
    }
    return { ready: true };
}

export interface AttachmentLike {
    name: string;
    type: string;
    size: number;
}

export type AgentAttachmentCheck =
    | { ok: true }
    | { ok: false; message: string; blockedIndex: number };

export const AGENT_ATTACHMENT_TOTAL_LIMIT = 10 * 1024 * 1024;

function matchesType(allowed: string[], type: string) {
    return allowed.some((pattern) =>
        pattern.endsWith('/*') ? type.startsWith(pattern.slice(0, -1)) : pattern === type
    );
}

function size(bytes: number) {
    return bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

/** Runs before anything leaves the browser. */
export function checkAgentAttachments(
    capabilities: AgentCapabilities | undefined,
    attachments: AttachmentLike[],
    agentName = 'This agent'
): AgentAttachmentCheck {
    if (!attachments.length) return { ok: true };
    const rules = capabilities?.attachments;
    if (!rules?.supported) {
        return {
            ok: false,
            message: `${agentName} can’t receive attachments. You can still send the text.`,
            blockedIndex: 0,
        };
    }
    if (rules.allowedMimeTypes?.length) {
        const blockedIndex = attachments.findIndex((a) => !matchesType(rules.allowedMimeTypes!, a.type));
        if (blockedIndex >= 0) {
            return {
                ok: false,
                message: `${agentName} can’t read ${attachments[blockedIndex]!.name}.`,
                blockedIndex,
            };
        }
    }
    const limit = Math.min(rules.maxBytes ?? AGENT_ATTACHMENT_TOTAL_LIMIT, AGENT_ATTACHMENT_TOTAL_LIMIT);
    if (attachments.reduce((total, a) => total + a.size, 0) > limit) {
        return {
            ok: false,
            message: `Attachments for ${agentName} must total ${size(limit)} or less.`,
            // Suggest one file, starting with the last added. The owner can also remove any preview.
            blockedIndex: attachments.length - 1,
        };
    }
    return { ok: true };
}
