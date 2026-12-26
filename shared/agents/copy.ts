/** Plain-language strings shared by the Agents components. No protocol names. */
import type { AgentBinding, AgentTurnBannerState, ApprovalRequest } from './types';

export function relativeTime(timestamp: number | undefined, now = Date.now()): string {
    if (!timestamp) return 'not yet';
    const seconds = Math.round((timestamp - now) / 1000);
    const abs = Math.abs(seconds);
    if (abs < 45) return 'just now';
    const format = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
    if (abs < 3600) return format.format(Math.round(seconds / 60), 'minute');
    if (abs < 86400) return format.format(Math.round(seconds / 3600), 'hour');
    return format.format(Math.round(seconds / 86400), 'day');
}

export function agentStatusLabel(
    binding: Pick<AgentBinding, 'status' | 'lastContactAt' | 'pausedAt'>,
    now = Date.now()
): string {
    switch (binding.status) {
        case 'connected':
            return 'Online';
        case 'connecting':
            return 'Connecting…';
        case 'paused':
            return 'Paused';
        case 'needs_auth':
            return 'Needs sign-in';
        case 'disconnected':
            return 'Disconnected';
        case 'error':
            return 'Needs attention';
        default:
            return binding.lastContactAt
                ? `Offline · last connected ${relativeTime(binding.lastContactAt, now)}`
                : 'Offline';
    }
}

/** Beside an agent's name in a list, so it doesn't repeat the name. */
export const COULDNT_ADD = 'Couldn’t add it.';
export function addFailure({ code, error }: { code?: string; error: string }): string {
    switch (code) {
        case 'agent_offline': return 'It’s offline. Start it, then try again.';
        case 'needs_auth': return 'Sign in to it, then try again.';
        case 'host_paused': return 'OR3 is paused. Resume it, then try again.';
        default: return error;
    }
}

const agents = (count: number) => count === 1 ? '1 agent' : `${count} agents`;
export const agentListCopy = {
    count: agents,
    more: (count: number, product: string) => `${count} more in ${product}`,
    /** The one button of the list. `only` is the name when a single agent is ticked. */
    add: (count: number, only?: string) => count === 1 && only ? `Add ${only}` : count ? `Add ${agents(count)}` : 'Add agents',
    adding: (count: number) => `Adding ${agents(count)}…`,
    added: (count: number, failed: number) => [
        count ? `Added ${agents(count)}.` : '',
        failed ? `Couldn’t add ${agents(failed)}.` : '',
    ].filter(Boolean).join(' '),
};

type BannerActionId = 'retry' | 'reconnect' | 'check' | 'acknowledge' | 'sign_in' | 'cancel_sign_in' | 'remove_attachment' | 'resume';

export interface BannerCopy {
    tone: 'info' | 'warning' | 'error';
    title: string;
    /** Only what the title and button don't already say. */
    detail?: string;
    action?: { id: BannerActionId; label: string };
    secondary?: { id: BannerActionId; label: string };
}

export function bannerCopy(
    state: AgentTurnBannerState,
    agentName: string,
    hostName: string,
    /** In the Mac app, where there is no command to run. */
    inApp = false
): BannerCopy {
    switch (state.kind) {
        case 'reconnecting':
            return { tone: 'info', title: inApp ? 'Reconnecting to your agents…' : 'Reconnecting to the local connector…',
                action: { id: 'retry', label: 'Retry now' } };
        case 'relink':
            return { tone: 'warning', title: inApp ? 'Open OR3 again to continue' : 'Link this browser again',
                detail: inApp ? 'Copy any unsent message first, then quit OR3 and open it.'
                    : 'Run or3-agent-connector open on this computer. Keep this tab open for your draft.' };
        case 'offline':
            return {
                tone: 'warning',
                title: `${agentName} is offline`,
                action: state.reconnectable
                    ? { id: 'reconnect', label: 'Reconnect' }
                    : { id: 'retry', label: 'Try again' },
            };
        case 'private':
            return {
                tone: 'info',
                title: 'Open this conversation in local OR3 Chat',
                detail: 'Open it on the computer that runs your agent. This page can’t read or send it.',
            };
        case 'paused':
            if (state.hostPaused) return {
                tone: 'info',
                title: inApp ? 'OR3 is paused' : 'The connector is paused',
                detail: inApp ? 'Choose Resume in the menu bar.' : 'Run or3-agent-connector resume on this computer.',
                ...(!inApp && { action: { id: 'retry', label: 'Check status' } }),
            };
            return {
                tone: 'info',
                title: `${agentName} is paused`,
                action: { id: 'resume', label: 'Resume' },
            };
        case 'sign_in':
            if (state.signingIn) return {
                tone: 'info',
                title: `Finish signing in to ${agentName}`,
                detail: `Use the browser page it opened on ${hostName}.`,
                action: { id: 'cancel_sign_in', label: 'Cancel' },
            };
            return {
                tone: 'warning',
                title: `${agentName} needs you to sign in again`,
                detail: state.command && `Run this on ${hostName}.`,
                action: state.command
                    ? { id: 'reconnect', label: 'Check again' }
                    : { id: 'sign_in', label: 'Sign in' },
            };
        case 'uncertain':
            return {
                tone: 'warning',
                title: 'We couldn’t confirm if this finished',
                detail: `${agentName} may have completed it. Nothing is sent again on its own.`,
                action: { id: 'check', label: state.checking ? 'Checking…' : 'Check result' },
                secondary: { id: 'acknowledge', label: 'Got it, continue' },
            };
        case 'send_failed':
            return { tone: 'error', title: 'Message not sent', detail: state.message };
        case 'unsupported_attachment':
            return {
                tone: 'warning',
                title: 'Attachment can’t be sent',
                detail: state.message,
                action: { id: 'remove_attachment', label: 'Remove attachment' },
            };
        case 'disconnected':
            return {
                tone: 'info',
                title: `${agentName} is disconnected`,
                detail: `Connect it again from Add agent on ${hostName}.`,
            };
    }
}

export const APPROVAL_CHAT_NOTE = 'Or reply yes or no.';

/**
 * Permission buttons keep fixed verbs so an agent can't relabel them into
 * standing access. Only show qualifiers to distinguish choices with the same verb.
 */
export function decisionOptions(approval: Pick<ApprovalRequest, 'options'>) {
    const options = approval.options.filter((o) => o.kind === 'allow_once' || o.kind === 'deny');
    return options.map((option) => {
        const verb = option.kind === 'allow_once' ? 'Allow once' : 'Deny';
        const peers = options.filter((o) => o.kind === option.kind);
        if (peers.length === 1) return { option, verb, description: '' };
        const label = option.label.trim();
        const duplicate = peers.some(peer => peer !== option && peer.label.trim() === label);
        const number = `Option ${peers.indexOf(option) + 1}`;
        const description = !label || label.toLowerCase() === verb.toLowerCase() ? number
            : duplicate ? `${label} (${number})` : label;
        return { option, verb, description };
    });
}
