/** First-action handles belong to one host-issued activation and its principal. */
import { SelectionHandleAuthority } from '~~/shared/plugins/authority/effective-authority';
import type { HostActivationRecord } from '../isolation/activation-registry';

type SelectionScope = Pick<HostActivationRecord, 'pluginId' | 'workspaceId' | 'userId' | 'packageDigest'>;

interface RetainedAuthority {
    readonly record: HostActivationRecord;
    readonly authority: SelectionHandleAuthority;
}

// Generations are unique and monotonic within this host process.
const authorities = new Map<number, RetainedAuthority>();
// The bounded activation registry owns eviction and releases the matching generation.

export function retainSelectionAuthority(record: HostActivationRecord): void {
    authorities.set(record.generation, { record, authority: new SelectionHandleAuthority(record) });
}

/** Resolve an explicit generation, or the latest live activation in this scope. */
export function getRetainedSelectionAuthority(
    scope: SelectionScope,
    generation?: number,
): SelectionHandleAuthority | null {
    const now = Date.now();
    const matches = ({ record }: RetainedAuthority) =>
        record.pluginId === scope.pluginId && record.workspaceId === scope.workspaceId
        && record.userId === scope.userId && record.packageDigest === scope.packageDigest
        && record.expiresAt > now;

    if (generation !== undefined) {
        const entry = authorities.get(generation);
        return entry && matches(entry) ? entry.authority : null;
    }
    let latest: SelectionHandleAuthority | null = null;
    for (const entry of authorities.values()) {
        if (matches(entry)) latest = entry.authority;
    }
    return latest;
}

export function releaseSelectionAuthority(generation: number): void {
    authorities.delete(generation);
}
