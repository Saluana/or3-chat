import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createError } from 'h3';
import { remoteAdmin } from './remote-registration';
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
    const state = remoteAdmin();
    if (policy.mode === 'everyone' && (state?.mode === 'open' || state?.opening)) {
        throw createError({ statusCode: 409, statusMessage: 'Close open registration before allowing trusted plugins for everyone.' });
    }
    const file = policyPath();
    const temp = file + '.' + randomUUID();
    writeFileSync(temp, JSON.stringify(policy), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, file);
}

export function memberPluginNotice(access: { workspaceOrigin?: string }) {
    if (!trustedWorkspaceSite(access.workspaceOrigin)) return false;
    const { mode, selected } = readRemotePluginPolicy();
    return mode === 'everyone' ? remoteAdmin()?.mode !== 'open' : mode === 'selected' && selected.length > 0;
}

// Members are owners of their own personal workspaces. Only the authenticated
// transport role identifies the Mac owner. Account selection uses Basic Auth IDs.
export function allowRemoteTrustedPlugins(access: { role: 'member' | 'owner'; workspaceOrigin?: string }, providerId: string) {
    if (!trustedWorkspaceSite(access.workspaceOrigin)) return false;
    const { mode, selected } = readRemotePluginPolicy();
    if (mode === 'disabled') return false;
    return access.role === 'owner' || (mode === 'everyone' && remoteAdmin()?.mode !== 'open') || (mode === 'selected' && selected.includes(providerId));
}
