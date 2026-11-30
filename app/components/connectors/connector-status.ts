import { cloudConnectorMessages } from '~~/shared/chat/cloud-connectors';
import type { ConnectorStatus, ConnectorTestStatus } from '~/composables/connectors/useConnectors';

/** One named state per connector: green ready, amber attention, red unavailable. */
export const connectorStatusBadge: Record<ConnectorStatus, { label: string; color: 'success' | 'warning' | 'error' }> = {
    ready: { label: 'Ready', color: 'success' },
    untested: { label: 'Not checked', color: 'warning' },
    'needs-key': { label: 'Needs key', color: 'warning' },
    'sign-in-expired': { label: 'Sign in again', color: 'warning' },
    'vault-unavailable': { label: 'Saved sign-ins are unavailable — try again', color: 'error' },
    disconnected: { label: 'Disconnected', color: 'warning' },
    'temporary-failure': { label: 'Unavailable', color: 'error' },
    incompatible: { label: 'Not usable', color: 'error' },
};

/** What to do after a check that did not pass. */
export function connectorCheckMessage(status: ConnectorTestStatus | null, name: string, triedKey: boolean): string {
    if (status === 'sign-in-expired' || status === 'vault-unavailable') return cloudConnectorMessages[status];
    if (status === 'needs-key') return triedKey ? 'That key didn’t work. Check it and try again.' : `${name} needs a key.`;
    if (status === 'temporary-failure') return `Couldn’t reach ${name}. Check the web address or try again.`;
    if (status === 'incompatible') return `${name} answered, but offers nothing OR3 can use in chat.`;
    return '';
}

export function connectorLastUsed(at: number | null, now = Date.now()): string {
    if (!at) return 'Not used yet';
    const minutes = Math.round((at - now) / 60_000);
    const format = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    if (Math.abs(minutes) < 1) return 'Used just now';
    if (Math.abs(minutes) < 60) return `Used ${format.format(minutes, 'minute')}`;
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 24) return `Used ${format.format(hours, 'hour')}`;
    return `Used ${format.format(Math.round(hours / 24), 'day')}`;
}

/** Connector settings reject with plain-language messages (including stale edits); show them as written. */
export function connectorErrorMessage(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback;
}

/** Keep the workspace's connected apps ahead of those still needing setup. */
export function savedSignInsFirst<T extends { cloud: boolean; grant?: string | null }>(rows: readonly T[]) {
    return [...rows].sort((a, b) => Number(b.cloud && !!b.grant) - Number(a.cloud && !!a.grant));
}
