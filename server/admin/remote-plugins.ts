import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { remotePluginModes, trustedWorkspaceSite, type RemotePluginPolicy } from '../../shared/remote-access/trusted-plugins';
import { resolveAdminDataDir } from './auth/data-paths';

export const remotePluginPolicy = z.object({
    mode: z.enum(remotePluginModes),
    selected: z.array(z.string().min(1).max(256)).max(32),
}).strict();

function policyPath() {
    return join(resolveAdminDataDir(), 'remote-plugins.json');
}

export function readRemotePluginPolicy(): RemotePluginPolicy {
    try {
        return remotePluginPolicy.parse(JSON.parse(readFileSync(policyPath(), 'utf8')));
    } catch (error) {
        // A damaged policy must never silently grant access.
        return { mode: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'owner' : 'disabled', selected: [] };
    }
}

export function saveRemotePluginPolicy(policy: RemotePluginPolicy) {
    const file = policyPath();
    const temp = file + '.' + randomUUID();
    writeFileSync(temp, JSON.stringify(policy), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, file);
}

// Members are owners of their own personal workspaces. Only the authenticated
// transport role identifies the Mac owner. Account selection uses Basic Auth IDs.
export function allowRemoteTrustedPlugins(access: { role: 'member' | 'owner'; workspaceOrigin?: string }, providerId: string) {
    if (!trustedWorkspaceSite(access.workspaceOrigin)) return false;
    const { mode, selected } = readRemotePluginPolicy();
    if (mode === 'disabled') return false;
    return access.role === 'owner' || mode === 'everyone' || (mode === 'selected' && selected.includes(providerId));
}
