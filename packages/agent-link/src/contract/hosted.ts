/** Hosted directory wire contract. Times are absolute Unix milliseconds. */
import type { LinkOffer } from './linking.ts';
import type { Route } from './provider.ts';

export const REMOTE_INTENT = { 'x-or3-remote-intent': 'approve' } as const;
export const REMOTE_API = '/api/remote-access';
export const REMOTE_GUEST_PATH = '/remote-access/guest';

// A single DNS label. The generated namespace and infrastructure names are never assignable.
const reserved = new Set((
    'account accounts admin api app assets auth billing cdn chat clerk clkmail cloud dashboard dev docs ' +
    'download downloads email help home internal login logout mail marketplace media or3 preview production ' +
    'proxy register relay remote security settings shop signin signup stage staging static status support ' +
    'test updates vault web webhook webhooks websocket www'
).split(' '));
export function validRemoteName(name: string) {
    return /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(name) && !name.includes('--') &&
        !name.startsWith('m-') && !reserved.has(name);
}

// Existing .chat reservations remain valid. Never route those names to
// infrastructure on .net or let another owner claim them.
const infrastructure = new Set((
    'vps vpn ssh ftp sftp dns ns1 ns2 ns3 ns4 smtp imap pop pop3 mx1 mx2 ' +
    'webmail autodiscover autoconfig postmaster dmarc mta-sts'
).split(' '));
export function claimableRemoteName(name: string) {
    return validRemoteName(name) && !infrastructure.has(name);
}

// Existing reservations must still resolve when a label is retired from sale.
const retired = new Set(['verify', 'verification', 'payments', 'payment', 'sso', 'official', 'checkout', 'identity']);
export function availableForClaim(name: string) {
    return claimableRemoteName(name) && !retired.has(name);
}

// The desktop trusts a fixed directory and its paired workspace site. A lease
// cannot nominate another domain or cross the staging/production boundary.
export function workspaceSite(directory: string) {
    if (directory === 'https://staging.or3.chat') return 'https://staging.or3.net';
    if (directory === 'https://or3.chat') return 'https://or3.net';
    return '';
}

export interface RemoteSettings {
    workspaceSite?: string;
    origin: string | null;
    revision: number | null;
    paid: boolean;
    address: { name: string; enabled: boolean } | null;
}

export function remoteSlug(hostname: string, origin: string): string | null {
    const name = remoteLabel(hostname, origin);
    return name?.startsWith('m-') ? name : null;
}

/** Syntax only. The hosted directory must also verify ownership and entitlement. */
export function remoteLabel(hostname: string, origin: string): string | null {
    if (!origin || !hostname) return null;
    try {
        const url = new URL(origin);
        if (url.protocol !== 'https:' || url.origin !== origin || url.port) return null;
        const [name, ...suffix] = hostname.toLowerCase().split('.');
        return name && (/^m-[0-9a-f]{12}$/.test(name) || validRemoteName(name)) && suffix.join('.') === url.hostname ? name : null;
    } catch { return null; }
}

// The directory supplies the actual browser origin on custom-address admissions.
// A sibling name is never sufficient without that exact admission.
export function admittedOrigin(binding: string, supplied: unknown): string | undefined {
    if (supplied === undefined) return binding;
    if (typeof supplied !== 'string') return;
    const suffix = binding.slice(binding.indexOf('.', 'https://'.length));
    const site = workspaceSite('https://' + suffix.slice(1));
    if (site) {
        const splitSuffix = '.' + new URL(site).hostname;
        const label = supplied.slice('https://'.length, -splitSuffix.length);
        if (supplied === 'https://' + label + splitSuffix &&
            (claimableRemoteName(label) || binding === 'https://' + label + suffix)) return supplied;
    }
    const name = supplied.slice('https://'.length, -suffix.length);
    if (validRemoteName(name) && supplied === 'https://' + name + suffix) return supplied;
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
    workspaceSite?: string;
    addressName?: string;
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
