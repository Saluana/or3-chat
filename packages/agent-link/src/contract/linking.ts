/**
 * Linking. These messages travel inside the `XX` handshake's channel, before either side trusts the other.
 *
 *   device → host   hello    who is asking, and the key it will sign sends with
 *   host   → device commit   hash of the host's hidden random number
 *   device → host   nonce    the device's random number
 *   host   → device reveal   the hidden number, which the device checks against the commit
 *            both show the same six digits, and a person compares them
 *   host   → device result   allowed or not
 *
 * Why the commit comes first: six digits are short enough that someone in the middle could try keys
 * until both screens agree. The host is bound to its number before it sees the device's, and the device
 * picks its own without knowing the host's, so an attacker gets one try in a million. This is the
 * published method behind Bluetooth's numeric comparison.
 *
 * The code comes from the handshake's own hash, both numbers and everything in `hello`, so a changed
 * name or sending key changes the code as well. Any message out of this order ends the attempt.
 */
import { hasShape, isBoolean, isBytes, isId, isOneOf, isShownName, isCount, ProtocolError, type Check } from './check.ts';
import { isUnlockMinutes, type UnlockMinutes } from './limits.ts';
import type { LockMethod, RequestMethod, SendProof } from './frames.ts';
import { isRoute, type MessagePipe, type Route } from './provider.ts';

/** What the OR3 server passes on. No names, no agents, no keys. */
export interface LinkOffer {
    offerId: string;
    route: Route;
    /** Milliseconds since 1970. */
    endsAt: number;
}
/** 128 random bits. Knowing it is what lets a device ask, so it must not be guessable. */
export const isOfferId: Check<string> = isBytes(16);
export const isLinkOffer = (value: unknown): value is LinkOffer =>
    hasShape(value, { offerId: isOfferId, route: isRoute, endsAt: isCount });

export type LinkFromDevice =
    | { type: 'link.hello'; offerId: string; deviceName: string; sendingKey: SendingKey }
    | { type: 'link.nonce'; nonce: string }
    | { type: 'link.resume'; offerId: string; handshake: string }
    | { type: 'link.cancel' };
export type LinkRefusal = 'link_refused' | 'offer_expired' | 'offer_unavailable' | 'remote_off';
export type LinkFromHost =
    | { type: 'link.commit'; commitment: string }
    | { type: 'link.reveal'; nonce: string; hostName: string }
    | { type: 'link.result'; allowed: true; deviceId: string }
    | { type: 'link.result'; allowed: false; reason: LinkRefusal };

/** A public key whose private half can't leave the browser. `spki` is DER as unpadded base64url. */
export interface SendingKey { algorithm: 'ed25519' | 'p256'; spki: string }
const isSendingKey = (value: unknown): value is SendingKey =>
    (hasShape(value, { algorithm: isOneOf('ed25519'), spki: isBytes(44) })) ||
    (hasShape(value, { algorithm: isOneOf('p256'), spki: isBytes(91) }));

const isTrue = (value: unknown): value is true => value === true;
const isFalse = (value: unknown): value is false => value === false;
const type = (name: string) => isOneOf(name);

const isLinkFromDevice = (value: unknown): value is LinkFromDevice =>
    hasShape(value, { type: type('link.hello'), offerId: isOfferId, deviceName: isShownName, sendingKey: isSendingKey }) ||
    hasShape(value, { type: type('link.nonce'), nonce: isBytes(32) }) ||
    hasShape(value, { type: type('link.resume'), offerId: isOfferId, handshake: isBytes(32) }) ||
    hasShape(value, { type: type('link.cancel') });
const isLinkFromHost = (value: unknown): value is LinkFromHost =>
    hasShape(value, { type: type('link.commit'), commitment: isBytes(32) }) ||
    hasShape(value, { type: type('link.reveal'), nonce: isBytes(32), hostName: isShownName }) ||
    hasShape(value, { type: type('link.result'), allowed: isTrue, deviceId: isId }) ||
    hasShape(value, {
        type: type('link.result'), allowed: isFalse,
        reason: isOneOf('link_refused', 'offer_expired', 'offer_unavailable', 'remote_off'),
    });

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const encodeLinkMessage = (message: LinkFromDevice | LinkFromHost) => encoder.encode(JSON.stringify(message));
function read<T>(bytes: Uint8Array, check: Check<T>): T {
    try {
        const value: unknown = bytes.length <= 4096 ? JSON.parse(decoder.decode(bytes)) : undefined;
        if (check(value)) return value;
    } catch { /* Refused below. */ }
    throw new ProtocolError();
}
export const parseLinkFromDevice = (bytes: Uint8Array) => read(bytes, isLinkFromDevice);
export const parseLinkFromHost = (bytes: Uint8Array) => read(bytes, isLinkFromHost);

/** What the host's own screens show while someone links a device. */
export type LinkStatus =
    | { phase: 'off' }
    | { phase: 'waiting'; offer: LinkOffer }
    | { phase: 'code'; offerId: string; deviceName: string; code: string; endsAt: number }
    | { phase: 'done'; deviceId: string; deviceName: string }
    | { phase: 'ended'; reason: LinkRefusal | 'code_mismatch' | 'cancelled' };

/** What the host's own screens show for each linked device. */
export interface LinkedDevice {
    deviceId: string;
    name: string;
    agentIds: string[];
    approvals: boolean;
    lockReading: boolean;
    unlockMinutes?: UnlockMinutes;
    unlockMethod?: LockMethod;
    /** The workspace window of the Mac app on this same computer. */
    thisMac?: true;
    blocked: boolean;
    linkedAt: number;
    lastUsedAt?: number;
    connected: boolean;
}
export type LinkedDeviceChange = Partial<Pick<LinkedDevice, 'agentIds' | 'approvals' | 'lockReading' | 'unlockMinutes'>>;
export function isLinkedDeviceChange(value: unknown): value is LinkedDeviceChange {
    return hasShape(value, {}, {
        agentIds: (ids): ids is string[] => Array.isArray(ids) && ids.length > 0 && ids.length <= 64 && ids.every(isId),
        approvals: isBoolean,
        lockReading: isBoolean,
        unlockMinutes: isUnlockMinutes,
    }) && Object.keys(value).length > 0;
}

/** What this browser remembers about the computer it is linked to. The keys stay with whoever made them. */
export interface SavedLink {
    deviceId: string;
    hostName: string;
    route: Route;
    linkedAt: number;
}
export type LinkOutcome = { allowed: true; link: SavedLink } | { allowed: false; reason: LinkRefusal | 'code_mismatch' | 'cancelled' };
export interface LinkAttempt {
    /** The six digits, once both sides have shown their numbers. Rejects if it never gets that far. */
    readonly code: Promise<string>;
    /** Never rejects. */
    readonly outcome: Promise<LinkOutcome>;
    cancel(): void;
}
/**
 * The device's side of layer 2. It owns this browser's keys and its saved link. Everything above it sees
 * plain frames, so a stand-in can take its place.
 */
export interface LinkedAccess {
    saved(): Promise<SavedLink | undefined>;
    /** `name` is what the host shows before Allow, such as "Safari on iPad". */
    link(offer: LinkOffer, name: string): LinkAttempt;
    /** Finds the host, proves who both ends are, and hands over a pipe of frames. */
    open(link: SavedLink, signal: AbortSignal): Promise<MessagePipe>;
    /** Signs one request with the sending key. */
    prove(request: ProofRequest): Promise<SendProof>;
    /** The host moved. */
    saveRoute(route: Route): Promise<void>;
    forget(): Promise<void>;
}
export interface ProofRequest {
    link: SavedLink;
    method: RequestMethod;
    path: string;
    body: unknown;
    deviceGeneration: number;
}
