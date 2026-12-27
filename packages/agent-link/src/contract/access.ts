/** Layer 3's decision, as one pure function. The connector calls it for every request, whoever asks. */
import type { MatchedAction } from './actions.ts';
import type { LinkErrorCode } from './errors.ts';

/** What a linked device may do right now. The connector's own records decide it, never the device. */
export interface DeviceAccess {
    agentIds: readonly string[];
    unlocked: boolean;
    /** Linked, but no passkey or PIN chosen yet, so there is nothing to unlock with. */
    needsSetup?: boolean;
    approvals: boolean;
    lockReading: boolean;
}
export type Caller =
    /** The Mac app over its private socket. A page in its window is `window`. Its own code is `shell`. */
    | { kind: 'owner'; from: 'window' | 'shell' }
    /** The development browser on this computer. */
    | { kind: 'local' }
    /** `access` is asked again for every request and event. Undefined means the device was removed. */
    | { kind: 'device'; deviceId: string; access(): DeviceAccess | undefined };
/** What the secure channel checked about this one request. */
export interface Proven {
    /** Signed by the device's sending key, over this exact request, and never seen before. */
    signed?: boolean;
    /** Agreed to with a fresh passkey, or in a macOS prompt, for this exact request. */
    approved?: boolean;
}

/** Why this caller may not do this. Anything not allowed here by name is refused. */
export function refusal(caller: Caller, action: MatchedAction, proven: Proven = {}): LinkErrorCode | undefined {
    if (caller.kind === 'owner' || caller.kind === 'local')
        return action.shellOnly && !(caller.kind === 'owner' && caller.from === 'shell') ? 'mac_app_required' : undefined;
    // Anything that isn't a device by name gets nothing.
    const access = (caller.kind as unknown) === 'device' ? caller.access() : undefined;
    if (!access) return 'removed';
    const locked = access.needsSetup ? 'setup_required' : 'locked';
    switch (action.class) {
        case 'stop':
            return;
        case 'read':
            return access.lockReading && !access.unlocked ? locked : undefined;
        case 'send':
            return !access.unlocked ? locked : proven.signed === true ? undefined : 'signature_required';
        case 'approve':
            return !access.approvals ? 'approvals_off' : proven.approved !== true ? 'passkey_required' :
                proven.signed === true ? undefined : 'signature_required';
        default:
            return 'host_only';
    }
}
