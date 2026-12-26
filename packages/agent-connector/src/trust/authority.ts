import type { ByeReason } from '../../../agent-link/src/contract/index.ts';
import type { JournalStore, LinkedDeviceRecord } from '../storage/index.ts';
import { requireCondition as check } from '../storage/host-store.ts';

export const LOCAL_OWNER_ID = 'local-owner';
export const LOCAL_WORKSPACE_ID = 'local-workspace';

/** One live connection from a linked device. */
export interface TrackedSession {
    deviceId: string;
    /** The device's generation when it connected. */
    generation: number;
    /** The host's, too. It goes up on every pause, even one shorter than this check. */
    hostGeneration: number;
    close(reason: ByeReason): void;
}

/** Why this computer takes nothing from linked devices right now. */
export function remoteClosed(store: JournalStore, device?: Pick<LinkedDeviceRecord, 'method'>): ByeReason | undefined {
    const { paused, hostRemoteEnabled, userEnabled, instanceEnabled } = store.getHostState();
    // The Mac app's own workspace window is not another device, so that switch isn't about it.
    if ((!hostRemoteEnabled && device?.method?.kind !== 'mac') || !userEnabled || !instanceEnabled) return 'remote_off';
    return paused ? 'host_paused' : undefined;
}

/**
 * Who may still be connected. The records on disk decide, so a command typed in a terminal ends a live
 * connection too: `refreshSessions` runs after every change here and twice a second.
 */
export class HostAuthority {
    readonly store: JournalStore;
    readonly ownerId: string;
    #sessions = new Set<TrackedSession>();
    constructor(store: JournalStore, ownerId = LOCAL_OWNER_ID) {
        this.store = store;
        this.ownerId = ownerId;
    }
    trackSession(session: TrackedSession) {
        this.#sessions.add(session);
        return () => void this.#sessions.delete(session);
    }
    refreshSessions() {
        if (!this.#sessions.size) return;
        const { hostGeneration } = this.store.getHostState();
        const devices = this.store.linkedDevices();
        for (const session of [...this.#sessions]) {
            const device = devices.find(({ deviceId }) => deviceId === session.deviceId);
            // After a change of access the device comes straight back and learns what it may do now.
            const reason = !device ? 'removed' : remoteClosed(this.store, device) ?? (device.generation !== session.generation ||
                hostGeneration !== session.hostGeneration ? 'stopping' : undefined);
            if (!reason) continue;
            this.#sessions.delete(session);
            session.close(reason);
        }
    }
    removeDevice(deviceId: string) {
        try {
            this.store.removeLinkedDevice(deviceId);
        } finally {
            this.refreshSessions();
        }
    }
    /** Every linked device has to be linked again. */
    stopAllRemoteAccess() {
        try {
            return this.store.stopAllRemoteAccess();
        } finally {
            for (const session of [...this.#sessions]) {
                this.#sessions.delete(session);
                session.close('removed');
            }
        }
    }
}
export { HostAuthority as Authority };

/** Text stays inert even if it looks like a command, JSON decision or approval card. */
export function sanitizeUntrustedTextBoundary(text: unknown) {
    check(typeof text === 'string' && text.trim() && text.length <= 64_000, 'invalid_message');
    return { type: 'chat' as const, text };
}
