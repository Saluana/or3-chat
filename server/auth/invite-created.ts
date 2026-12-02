import type { WorkspaceRole } from '~/core/hooks/hook-types';

type InviteScope = { kind: 'signup' } | { kind: 'workspace'; workspaceId: string; role: WorkspaceRole };
type CreatedInvite = InviteScope & { inviteId: string; email: string; expiresAt: number; inviteUrl: string };

declare module 'nitropack' {
    interface NitroRuntimeHooks {
        'auth.invite:action:created': (invite: Readonly<CreatedInvite>) => void | Promise<void>;
    }
}

export async function notifyInviteCreated(invite: CreatedInvite) {
    const domain = process.env.OR3_PUBLIC_DOMAIN;
    const origin = process.env.OR3_INVITE_PUBLIC_ORIGIN || (domain && domain !== 'localhost' && `https://${domain}`);
    const url = origin && URL.canParse(origin) ? new URL(origin) : null;
    if (!url || url.href !== url.origin + '/' || !(
        url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )) {
        if (origin) console.warn('[invites] Invalid invite public origin. Skipping email notification.');
        return;
    }
    try {
        await useNitroApp().hooks.callHookParallel('auth.invite:action:created', Object.freeze({
            ...invite, inviteUrl: new URL(invite.inviteUrl, url).href,
        }));
    } catch {
        // A provider error can contain the bearer link or recipient address.
        console.warn('[invites] Invite created, but an invite listener failed.');
    }
}
