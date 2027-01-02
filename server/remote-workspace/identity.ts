import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createError, H3Error, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import { getAuthProvider } from '../auth/registry';
import { getAuthWorkspaceStore } from '../auth/store/registry';
import { resolveSessionContext } from '../auth/session';
import { resolveInviteToken } from '../auth/registration';
import { normalizeSignupInviteCode } from '../auth/invite-token';
import { assertAccountOpen } from '../utils/account-deletion/registry';
import { remoteAdmin } from '../admin/remote-registration';
import { requireCan } from '../auth/can';
import type { Listener } from './loopback';

export type WorkspaceAccess = Listener & {
    role: 'owner' | 'member'; origin: string; workspaceOrigin?: string; deviceId: string;
    revision: number; sharingGeneration: number; sharedSince?: number;
    storageDirectory: string; ownerEmail: string;
    signal: AbortSignal; authenticated(): void; activity?(): void;
};
export interface Identity { providerId: string; user: string; workspace: string; email: string }

export function allowed(access: WorkspaceAccess) {
    if (access.signal.aborted || process.env.OR3_MAC_MANAGED_LOCAL !== 'true') return false;
    if (access.role === 'owner') return true;
    const active = remoteAdmin();
    return !!active && active.origin === access.origin && active.sharedSince === access.sharedSince;
}
function deny(): never { throw createError({ statusCode: 403, statusMessage: 'Access denied' }); }

export class MemberInvitationRequired extends H3Error {
    override statusCode = 403;
}

// Access records carry no passwords or session secrets. A restore rotates the
// installation revision outside the backup so restored records cannot authorize anyone.
function pin(access: WorkspaceAccess, key: string, identity: string, enroll: boolean) {
    const id = createHash('sha256').update(JSON.stringify([access.origin, access.revision, key])).digest('hex');
    const path = join(access.storageDirectory, 'admin', 'remote-' + id);
    if (!existsSync(path)) {
        // A password change can outlive its connection. Only the invitation flow
        // may complete enrollment, even when the current password is valid.
        if (!enroll && access.role === 'member') throw new MemberInvitationRequired('Access denied');
        if (!enroll) deny();
        writeFileSync(path, identity, { mode: 0o600, flag: 'wx' });
    }
    if (readFileSync(path, 'utf8') !== identity) deny();
}

export function canRegisterMember(access: WorkspaceAccess, pending: number) {
    const db = new DatabaseSync(join(access.storageDirectory, 'auth.sqlite'), { readOnly: true });
    try {
        const row = db.prepare('SELECT COUNT(*) AS members FROM basic_auth_accounts WHERE email <> ?').get(access.ownerEmail);
        return typeof row?.members === 'number' && row.members + pending < 32;
    } finally { db.close(); }
}

export function remotePluginUsers() {
    const db = new DatabaseSync(process.env.OR3_BASIC_AUTH_DB_PATH!, { readOnly: true });
    try {
        return db.prepare('SELECT id, email FROM basic_auth_accounts WHERE email <> ? ORDER BY email LIMIT 32')
            .all(process.env.NUXT_AUTH_BOOTSTRAP_EMAIL!) as { id: string; email: string }[];
    } finally { db.close(); }
}

function accountId(access: WorkspaceAccess, email: string) {
    const db = new DatabaseSync(join(access.storageDirectory, 'auth.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT id FROM basic_auth_accounts WHERE email = ?').get(email)?.id; }
    finally { db.close(); }
}

export async function startOwner(event: H3Event, access: WorkspaceAccess) {
    if (!allowed(access) || access.role !== 'owner') deny();
    // The bootstrap email comes from the launcher. The user must already exist.
    const id = accountId(access, access.ownerEmail);
    if (typeof id !== 'string' || !id) deny();
    const provider = getAuthProvider('basic-auth');
    const version = await provider?.appSessionVersion?.(id);
    if (!provider?.startAppSession || !version || !allowed(access)) deny();
    pin(access, 'owner', id, true);
    pin(access, 'device:' + access.deviceId, JSON.stringify([id, version]), true);
    assertAccountOpen('basic-auth', id);
    if (!await provider.startAppSession(event, id)) deny();
    return { ok: true as const };
}

// The Mac bundles SQLite. Session resolution returns the user's active workspace,
// which may be a team they own. Never follow a switch to another workspace.
function requirePersonalWorkspace(access: WorkspaceAccess, user: string, workspace: string) {
    const db = new DatabaseSync(join(access.storageDirectory, 'sync.sqlite'), { readOnly: true });
    try {
        const personal = db.prepare(`SELECT workspace_id FROM workspace_members
            WHERE workspace_id = (SELECT id FROM workspaces WHERE owner_user_id = ? AND deleted = 0
                ORDER BY created_at, rowid LIMIT 1)
            GROUP BY workspace_id HAVING COUNT(*) = 1 AND MIN(user_id) = ? AND MIN(role) = 'owner'`).get(user, user);
        if (personal?.workspace_id !== workspace) deny();
    } finally { db.close(); }
}

export async function checkIdentity(event: H3Event, access: WorkspaceAccess, previous?: Identity,
    enroll: boolean | { resetCode: string; email: string } = false) {
    const session = await resolveSessionContext(event);
    if (!session.authenticated) throw createError({ statusCode: 401 });
    const user = session.user?.id, email = session.user?.email?.toLowerCase();
    const workspace = session.workspace?.id, providerId = session.providerUserId;
    if (!allowed(access) || !user || !workspace || !email || !providerId || session.provider !== 'basic-auth'
        || session.role !== 'owner' || (previous && (previous.providerId !== providerId || previous.user !== user || previous.workspace !== workspace))) deny();
    assertAccountOpen('basic-auth', providerId, user);
    requireCan(session, 'workspace.read', { kind: 'workspace', id: workspace });
    requirePersonalWorkspace(access, user, workspace);
    if (access.role === 'member') {
        if (email === access.ownerEmail || session.deploymentAdmin) deny();
        if (typeof enroll === 'object') {
            // Consume the one-time grant only for the signed-in recipient. Do not
            // authorize the account until Basic Auth has rotated its password.
            if (email !== enroll.email || remoteAdmin()?.mode === 'disabled') deny();
            await invitation(event, access, enroll.resetCode, email);
        } else pin(access, 'member:' + providerId, JSON.stringify([user, workspace]), enroll);
    } else {
        if (email !== access.ownerEmail) deny();
        pin(access, 'owner', providerId, false);
        pin(access, 'owner-workspace', JSON.stringify([user, workspace]), true);
    }
    return { user, providerId, workspace, email };
}

export async function invitation(event: H3Event, access: WorkspaceAccess, code: unknown, consumeFor?: string) {
    if (!allowed(access) || access.role !== 'member' || !access.sharedSince ||
        typeof code !== 'string' || code.length > 64 || !normalizeSignupInviteCode(code)) deny();
    const config = useRuntimeConfig(event);
    const store = getAuthWorkspaceStore(config.public.sync.provider);
    const secret = config.auth.invite.tokenSecret;
    if (!store?.listSignupInvites || !secret) deny();
    const result = await resolveInviteToken(event, code, secret, store);
    if (!result.ok || !('invite_id' in result.payload)) deny();
    const { invite_id, email } = result.payload;
    // The existing token lookup intentionally excludes creation time. Consult
    // the corresponding admin record to reject links from earlier sharing periods.
    let cursor: string | undefined;
    do {
        const page = await store.listSignupInvites({ limit: 100, cursor });
        const row = page.invites.find(candidate => candidate.id === invite_id);
        if (row) {
            if (row.created_at < access.sharedSince || row.revoked_at || row.accepted_at || !allowed(access)) deny();
            if (consumeFor && (consumeFor !== email.toLowerCase() || !store.revokeSignupInvite
                || !(await store.revokeSignupInvite({ id: invite_id })).ok || !allowed(access))) deny();
            return { email, returning: !!accountId(access, email) };
        }
        cursor = page.next_cursor ?? undefined;
    } while (cursor && !access.signal.aborted);
    return deny();
}
