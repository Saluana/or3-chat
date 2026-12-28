/**
 * Layer 4. What an unlocked secure channel carries: the app's usual requests, answers and events, plus
 * unlocking. One connection per tab, shared by everything on it.
 *
 * A frame is one byte of kind and then its content: JSON, or a piece of a large body as raw bytes. Raw
 * pieces keep a 5 MB file from being base64-encoded a second time.
 */
import {
    hasShape, isBoolean, isBytes, isCount, isCountUpTo, isId, isObject, isOneOf, isShownName, ProtocolError, type Check,
} from './check.ts';
import { MAX_BODY_BYTES, MAX_FRAME_BYTES, MAX_OPEN_REQUESTS, MAX_RESPONSE_BYTES, PIN_LENGTH } from './limits.ts';
import { isRoute, type Route } from './provider.ts';

export type RequestMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

/** Stands in for a body too large for one frame. Its pieces follow, in order, as chunks with the same id. */
export interface SplitBody { bytes: number; sha256: string }

/**
 * Signed with the sending key. The host fills in the rest itself, from the request it received, and
 * checks the signature over all of it: device, agent, chat, permission, method, path and exact body.
 */
export interface SendProof {
    nonce: string;
    timestamp: number;
    hostGeneration: number;
    bindingGeneration: number;
    deviceGeneration: number;
    signature: string;
}

/** `mac`: macOS itself asks, in a window on the same Mac. The page can start that but never answer it. */
export type LockMethod = 'passkey' | 'pin' | 'mac';
export type LockState =
    /** Linked, but no passkey or PIN chosen yet. Behaves as locked. */
    | { state: 'setup' }
    | { state: 'locked'; method: LockMethod; triesLeft?: number }
    /** `until` is on the host's clock. `remainingMs` is what a device should count down. */
    | { state: 'unlocked'; method: LockMethod; until: number; remainingMs: number }
    | { state: 'blocked' };

/**
 * `setup` creates the passkey or PIN on first use. A PIN unlock with `replacePin` also asks the
 * computer to allow one passkey setup on this connection. `approve` covers one exact request:
 * `request` is the SHA-256 of its method, path and body, so the answer can't be used for another one.
 */
export type ChallengePurpose =
    | { purpose: 'setup' }
    | { purpose: 'unlock' }
    | { purpose: 'approve'; request: string };
/** WebAuthn's own JSON shapes. The passkey library on each side checks what is inside. */
export type PasskeyJson = Record<string, unknown>;
export type ChallengeAnswer = { kind: 'passkey'; response: PasskeyJson } | { kind: 'pin'; pin: string; replacePin?: true } | { kind: 'mac' };

export type FrameFromDevice =
    | { type: 'request'; id: number; method: RequestMethod; path: string; body?: unknown; split?: SplitBody; proof?: SendProof; approval?: string }
    /** The person gave up waiting. It does not undo a send. */
    | { type: 'abandon'; id: number }
    /** `after` is the last event this device has. Without it, only new events arrive. */
    | { type: 'subscribe'; after?: number }
    | ({ type: 'challenge.ask'; id: number } & ChallengePurpose)
    | { type: 'challenge.answer'; id: number; challengeId: string; answer: ChallengeAnswer }
    | { type: 'ping' }
    | { type: 'pong' };

export type FrameFromHost =
    /** Always first, so a device never shows a stale lock or name. */
    | { type: 'welcome'; hostName: string; deviceId: string; deviceGeneration: number; lock: LockState; approvals: boolean; paused: boolean; lockReading?: true }
    | { type: 'response'; id: number; status: number; body?: unknown; split?: SplitBody }
    | { type: 'event'; seq: number; event: unknown }
    /** Something changed that has no event of its own, or too much was missed: reload the state. */
    | { type: 'reset'; seq?: number }
    | { type: 'deleted'; threadId: string }
    | { type: 'lock'; lock: LockState }
    /** One use, one minute. `options` go to the browser's passkey call; without them only a PIN or macOS is accepted. */
    | { type: 'challenge'; id: number; challengeId: string; expiresInMs: number; options?: PasskeyJson }
    /** `approval` is what the approved request then carries. */
    | { type: 'challenge.result'; id: number; ok: true; approval?: string }
    | { type: 'challenge.result'; id: number; ok: false; reason: ChallengeRefusal }
    | { type: 'sleeping' }
    /** Woke up before this connection noticed. */
    | { type: 'awake' }
    /** The computer can now be found here. Replace the saved route. */
    | { type: 'route'; route: Route }
    /** The last frame before the host closes the connection. */
    | { type: 'bye'; reason: ByeReason }
    | { type: 'ping' }
    | { type: 'pong' };
export type ChallengeRefusal =
    /** `pin_too_easy` only answers `setup`, and nothing was saved. Ask for a new challenge with the next PIN. */
    'wrong_pin' | 'pin_too_easy' | 'passkey_failed' | 'not_confirmed' | 'challenge_expired' | 'blocked' | 'setup_required' | 'approvals_off' | 'passkey_required';
export type ByeReason = 'removed' | 'remote_off' | 'host_paused' | 'other_server' | 'too_many_connections' | 'protocol_error' | 'stopping';

export interface ChunkFrame { type: 'chunk'; id: number; index: number; bytes: Uint8Array }

const kinds = { json: 1, chunk: 2 } as const;
const chunkHeader = 9;
export const MAX_CHUNK_BYTES = MAX_FRAME_BYTES - chunkHeader;

const isAnything = (_value: unknown): _value is unknown => true;
const named = (name: string) => isOneOf(name);
const isRequestId: Check<number> = isCountUpTo(0xffff_ffff);
const isPasskeyJson = isObject;
/** Exactly the characters the host's router accepts: no escapes in the path, no dot segments. */
export const isRequestPath: Check<string> = (value): value is string =>
    typeof value === 'string' && value.length <= 2048 && /^\/api\/[\w./:@-]*(\?[\w.~%&=+!*'()-]*)?$/.test(value) &&
    !/\/\/|\.\./.test(value.split('?')[0]!);
const isSplit = (max: number): Check<SplitBody> => (value): value is SplitBody =>
    hasShape(value, { bytes: isCountUpTo(max), sha256: isBytes(32) }) && (value.bytes as number) > 0;
const isProof = (value: unknown): value is SendProof => hasShape(value, {
    nonce: isId, timestamp: isCount, hostGeneration: isCount, bindingGeneration: isCount, deviceGeneration: isCount, signature: isBytes(64),
});
const isMethod = isOneOf('GET', 'POST', 'PATCH', 'DELETE');
const isLockMethod = isOneOf('passkey', 'pin', 'mac');
export const isLockState = (value: unknown): value is LockState =>
    hasShape(value, { state: isOneOf('setup', 'blocked') }) ||
    hasShape(value, { state: isOneOf('locked'), method: isLockMethod }, { triesLeft: isCount }) ||
    hasShape(value, { state: isOneOf('unlocked'), method: isLockMethod, until: isCount, remainingMs: isCount });
export const isPin: Check<string> = (value): value is string =>
    typeof value === 'string' && value.length === PIN_LENGTH && /^[0-9]+$/.test(value);
const isAnswer = (value: unknown): value is ChallengeAnswer =>
    hasShape(value, { kind: isOneOf('passkey'), response: isPasskeyJson }) || hasShape(value, { kind: isOneOf('pin'), pin: isPin }, { replacePin: (v): v is true => v === true }) ||
    hasShape(value, { kind: isOneOf('mac') });
const oneBody = (value: Record<string, unknown>) => !(Object.hasOwn(value, 'body') && Object.hasOwn(value, 'split'));

type Rule = (value: unknown) => boolean;
const fromDevice: Record<FrameFromDevice['type'], Rule> = {
    request: (v) => hasShape(v, { type: named('request'), id: isRequestId, method: isMethod, path: isRequestPath },
        { body: isAnything, split: isSplit(MAX_BODY_BYTES), proof: isProof, approval: isId }) && oneBody(v) &&
        (v.method !== 'GET' || (!Object.hasOwn(v, 'body') && !Object.hasOwn(v, 'split'))),
    abandon: (v) => hasShape(v, { type: named('abandon'), id: isRequestId }),
    subscribe: (v) => hasShape(v, { type: named('subscribe') }, { after: isCount }),
    'challenge.ask': (v) =>
        hasShape(v, { type: named('challenge.ask'), id: isRequestId, purpose: isOneOf('setup', 'unlock') }) ||
        hasShape(v, { type: named('challenge.ask'), id: isRequestId, purpose: isOneOf('approve'), request: isBytes(32) }),
    'challenge.answer': (v) =>
        hasShape(v, { type: named('challenge.answer'), id: isRequestId, challengeId: isId, answer: isAnswer }),
    ping: (v) => hasShape(v, { type: named('ping') }),
    pong: (v) => hasShape(v, { type: named('pong') }),
};
const fromHost: Record<FrameFromHost['type'], Rule> = {
    welcome: (v) => hasShape(v, {
        type: named('welcome'), hostName: isShownName, deviceId: isId, deviceGeneration: isCount,
        lock: isLockState, approvals: isBoolean, paused: isBoolean,
    }, { lockReading: (value): value is true => value === true }),
    response: (v) => hasShape(v, { type: named('response'), id: isRequestId, status: isCountUpTo(599) },
        { body: isAnything, split: isSplit(MAX_RESPONSE_BYTES) }) && oneBody(v) && (v.status as number) >= 200,
    event: (v) => hasShape(v, { type: named('event'), seq: isCount, event: isObject }),
    reset: (v) => hasShape(v, { type: named('reset') }, { seq: isCount }),
    deleted: (v) => hasShape(v, { type: named('deleted'), threadId: isId }),
    lock: (v) => hasShape(v, { type: named('lock'), lock: isLockState }),
    challenge: (v) => hasShape(v, { type: named('challenge'), id: isRequestId, challengeId: isId, expiresInMs: isCount },
        { options: isPasskeyJson }),
    'challenge.result': (v) =>
        hasShape(v, { type: named('challenge.result'), id: isRequestId, ok: (ok): ok is true => ok === true }, { approval: isId }) ||
        hasShape(v, {
            type: named('challenge.result'), id: isRequestId, ok: (ok): ok is false => ok === false,
            reason: isOneOf('wrong_pin', 'pin_too_easy', 'passkey_failed', 'not_confirmed', 'challenge_expired', 'blocked', 'setup_required', 'approvals_off', 'passkey_required'),
        }),
    sleeping: (v) => hasShape(v, { type: named('sleeping') }),
    awake: (v) => hasShape(v, { type: named('awake') }),
    route: (v) => hasShape(v, { type: named('route'), route: isRoute }),
    bye: (v) => hasShape(v, {
        type: named('bye'),
        reason: isOneOf('removed', 'remote_off', 'host_paused', 'other_server', 'too_many_connections', 'protocol_error', 'stopping'),
    }),
    ping: (v) => hasShape(v, { type: named('ping') }),
    pong: (v) => hasShape(v, { type: named('pong') }),
};

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function encodeJson(frame: FrameFromDevice | FrameFromHost) {
    const json = encoder.encode(JSON.stringify(frame));
    const bytes = new Uint8Array(json.length + 1);
    bytes[0] = kinds.json;
    bytes.set(json, 1);
    return bytes;
}
/** For every frame that is small by nature. Use `encodeWithBody` for requests, responses and events. */
export function encodeFrame(frame: FrameFromDevice | FrameFromHost): Uint8Array {
    const bytes = encodeJson(frame);
    if (bytes.length > MAX_FRAME_BYTES) throw new ProtocolError('That frame is too large.');
    return bytes;
}

function parse<T>(bytes: Uint8Array, rules: Record<string, Rule>): T | ChunkFrame {
    if (bytes.length > MAX_FRAME_BYTES || bytes.length < 2) throw new ProtocolError();
    if (bytes[0] === kinds.chunk) {
        if (bytes.length <= chunkHeader) throw new ProtocolError();
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return { type: 'chunk', id: view.getUint32(1), index: view.getUint32(5), bytes: bytes.subarray(chunkHeader) };
    }
    if (bytes[0] !== kinds.json) throw new ProtocolError();
    let value: unknown;
    try {
        value = JSON.parse(decoder.decode(bytes.subarray(1)));
    } catch {
        throw new ProtocolError();
    }
    if (!isObject(value) || typeof value.type !== 'string' || !Object.hasOwn(rules, value.type) || !rules[value.type]!(value))
        throw new ProtocolError();
    return value as T;
}
export const parseFrameFromDevice = (bytes: Uint8Array) => parse<FrameFromDevice>(bytes, fromDevice);
export const parseFrameFromHost = (bytes: Uint8Array) => parse<FrameFromHost>(bytes, fromHost);

async function sha256(bytes: Uint8Array) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
    return toBase64Url(hash);
}
export function toBase64Url(bytes: Uint8Array) {
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
/** What an `approve` challenge is tied to, and what a sending key signs as its payload. */
export const hashRequest = (method: RequestMethod, path: string, body: unknown) =>
    sha256(encoder.encode(JSON.stringify([method, path, body ?? null])));

/** One frame when it fits, otherwise the frame with a `split` and then its pieces. Send them in order. */
export async function encodeWithBody(
    frame: Extract<FrameFromDevice, { type: 'request' }> | Extract<FrameFromHost, { type: 'response' }>,
): Promise<Uint8Array[]> {
    const whole = encodeJson(frame);
    if (whole.length <= MAX_FRAME_BYTES) return [whole];
    const { body, ...rest } = frame;
    const bytes = encoder.encode(JSON.stringify(body));
    if (bytes.length > (frame.type === 'request' ? MAX_BODY_BYTES : MAX_RESPONSE_BYTES))
        throw new ProtocolError('That body is too large.');
    const frames = [encodeFrame({ ...rest, split: { bytes: bytes.length, sha256: await sha256(bytes) } } as typeof frame)];
    for (let index = 0, at = 0; at < bytes.length; index++, at += MAX_CHUNK_BYTES) {
        const piece = bytes.subarray(at, at + MAX_CHUNK_BYTES);
        const chunk = new Uint8Array(chunkHeader + piece.length);
        const view = new DataView(chunk.buffer);
        chunk[0] = kinds.chunk;
        view.setUint32(1, frame.id);
        view.setUint32(5, index);
        chunk.set(piece, chunkHeader);
        frames.push(chunk);
    }
    return frames;
}

/**
 * Puts split bodies back together. Everything about them is limited before any memory is used, and a
 * body is handed over only when its length and hash both match.
 */
export class BodyAssembler {
    #open = new Map<number, { split: SplitBody; pieces: Uint8Array[]; received: number }>();
    #waiting = 0;
    #max: number;
    /** `maxWaiting` covers all unfinished bodies on one connection together. */
    constructor(maxWaiting: number) {
        this.#max = maxWaiting;
    }
    begin(id: number, split: SplitBody) {
        if (this.#open.has(id) || this.#open.size >= MAX_OPEN_REQUESTS || this.#waiting + split.bytes > this.#max)
            throw new ProtocolError();
        this.#waiting += split.bytes;
        this.#open.set(id, { split, pieces: [], received: 0 });
    }
    /** Undefined until the last piece. */
    async add(chunk: ChunkFrame): Promise<{ id: number; body: unknown } | undefined> {
        const entry = this.#open.get(chunk.id);
        if (!entry || chunk.index !== entry.pieces.length || entry.received + chunk.bytes.length > entry.split.bytes)
            throw new ProtocolError();
        // The caller may reuse its buffer.
        entry.pieces.push(chunk.bytes.slice());
        entry.received += chunk.bytes.length;
        if (entry.received < entry.split.bytes) return;
        this.drop(chunk.id);
        const bytes = new Uint8Array(entry.received);
        let at = 0;
        for (const piece of entry.pieces) {
            bytes.set(piece, at);
            at += piece.length;
        }
        if (await sha256(bytes) !== entry.split.sha256) throw new ProtocolError();
        try {
            return { id: chunk.id, body: JSON.parse(decoder.decode(bytes)) };
        } catch {
            throw new ProtocolError();
        }
    }
    /** Forgets an unfinished body. */
    drop(id: number) {
        const entry = this.#open.get(id);
        if (!entry) return;
        this.#open.delete(id);
        this.#waiting -= entry.split.bytes;
    }
    /** Drops every unfinished body when a session ends. */
    clear() {
        this.#open.clear();
        this.#waiting = 0;
    }
}
