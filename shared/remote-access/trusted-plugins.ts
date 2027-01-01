import { claimableRemoteName, remoteSlug } from './hosted';

// The directory authenticates the exact browser origin separately. Never run
// customer code in the legacy site shared with the main OR3 application.
export function trustedWorkspaceSite(origin?: string) {
    const match = /^https:\/\/([a-z0-9-]+)\.((?:staging\.)?or3\.net)$/.exec(origin ?? '');
    if (!match) return false;
    const [, name, site] = match;
    return !!name && (claimableRemoteName(name) || !!remoteSlug(name + '.' + site, 'https://' + site));
}

export const remotePluginModes = ['disabled', 'owner', 'selected', 'everyone'] as const;
export interface RemotePluginPolicy {
    mode: typeof remotePluginModes[number];
    selected: string[];
}
export interface RemotePluginSettings extends RemotePluginPolicy {
    users: { id: string; email: string }[];
}
