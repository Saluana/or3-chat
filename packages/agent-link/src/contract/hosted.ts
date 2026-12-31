/** Hosted directory wire contract. Times are absolute Unix milliseconds. */
import type { LinkOffer } from './linking.ts';
import type { Route } from './provider.ts';

export const REMOTE_INTENT = { 'x-or3-remote-intent': 'approve' } as const;
export const REMOTE_API = '/api/remote-access';
export const REMOTE_GUEST_PATH = '/remote-access/guest';

export function remoteSlug(hostname: string, origin: string): string | null {
    if (!origin || !hostname) return null;
    try {
        const url = new URL(origin);
        if (url.protocol !== 'https:' || url.origin !== origin || url.port) return null;
        const [name, ...suffix] = hostname.toLowerCase().split('.');
        return name && /^m-[0-9a-f]{12}$/.test(name) && suffix.join('.') === url.hostname ? name : null;
    } catch { return null; }
}

export interface EnrollmentRequest {
    installationId: string;
    hostKey: string;
    verifierHash: string;
}
export interface ApprovalRequest { requestId: string; authorizeUrl: string; expiresAt: number }
export type ApprovalPreview = { kind: 'mac'; installationId: string } | { kind: 'device'; origin: string };
export interface ApprovalResult { approved: true; returnUrl?: string }
export interface HostLease {
    expiredSessions?: string[];
    origin: string;
    revision: number;
    relayUrl: string;
    expiresAt: number;
    sharedAvailable: boolean;
}
export type EnrollmentResult = { pending: true } | (HostLease & { pending: false; credential: string });
export interface RenewRequest {
    sessions?: string[];
    revision: number;
    mode: 'private' | 'shared';
    route: Route;
    sharingGeneration: number;
    offer?: LinkOffer;
}
export interface RemoteBootstrap {
    mode: 'private' | 'shared';
    cloudOrigin: string;
    hostKey?: string;
    revision?: number;
}
export interface RemoteDevice {
    relayUrl: string;
    hostKey: string;
    revision: number;
    route: Route;
    offer?: LinkOffer;
    expiresAt: number;
    account: string;
}

export interface GatewayAuth { credential: string; revision: number; sharingGeneration: number }
export type GatewayControl = { type: 'ready' } | { type: 'open'; handle: string };
export interface GatewayConfirmation {
    type: 'authenticated';
    handle: string;
    revision: number;
    sharingGeneration: number;
}
