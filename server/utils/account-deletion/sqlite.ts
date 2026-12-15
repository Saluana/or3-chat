import { createHash } from 'node:crypto';
import { createError } from 'h3';
import { installConnectionClosureGuards } from '../plugins/connections/store/sqlite-closure';
import { installWebhookClosureGuards, eraseClosureWebhooks } from './webhooks';
import { bindClosureTriggers, contentTables, type ClosureDb } from './sqlite-guards';

export function closureIdentityDigest(providerId: string, providerUserId: string) {
    return createHash('sha256').update(JSON.stringify([providerId, providerUserId])).digest('hex');
}

function enrolled(db: ClosureDb) {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='closed_users'").get();
}

export function isClosureFenced(db: ClosureDb, providerId: string, providerUserId: string) {
    return enrolled(db) && !!db.prepare('SELECT 1 FROM closed_users WHERE identity_digest=?')
        .get(closureIdentityDigest(providerId, providerUserId));
}

export function isClosureUserFenced(db: ClosureDb, userId: string) {
    return enrolled(db) && !!db.prepare('SELECT 1 FROM closed_users WHERE user_id=?').get(userId);
}

export function installClosureGuards(db: ClosureDb) {
    bindClosureTriggers(db, closureIdentityDigest);
    installConnectionClosureGuards(db);
    installWebhookClosureGuards(db);
}

export interface ClosurePrincipal { userId: string; providerId: string; providerUserId: string }
export interface ClosureScope {
    privateWorkspaceIds: string[];
    sharedWorkspaceIds: string[];
    memberWorkspaceIds: string[];
    revision: string;
}

function check(value: unknown): asserts value {
    if (!value) throw createError({ statusCode: 409, statusMessage: 'Account deletion scope changed or requires review.' });
}
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const safeId = /^[a-zA-Z0-9_-]{1,128}$/;
const scopeDigest = (scope: ClosureScope) => digest([scope.revision, scope.privateWorkspaceIds, scope.sharedWorkspaceIds, scope.memberWorkspaceIds]);

/** Uses the provider's internal ID and the exact external account, never an email
 * or the client-selected workspace. Include previously soft-deleted workspaces. */
export function inspectClosureScope(db: ClosureDb, principal: ClosurePrincipal): ClosureScope {
    return inventory(db, principal).scope;
}

function inventory(db: ClosureDb, principal: ClosurePrincipal) {
    const { userId, providerId, providerUserId } = principal;
    check(safeId.test(userId) && providerId && providerUserId && !isClosureUserFenced(db, userId));
    const identity = db.prepare(`SELECT a.id,a.provider,a.provider_user_id,u.created_at
        FROM auth_accounts a JOIN users u ON u.id=a.user_id WHERE a.user_id=? LIMIT 2`).all(userId) as
        Array<{ id: string; provider: string; provider_user_id: string }>;
    check(identity.length === 1 && identity[0]?.provider === providerId && identity[0]?.provider_user_id === providerUserId);
    if (db.prepare("SELECT 1 FROM connect_environments WHERE user_id=? AND status='provisioning'").get(userId)) {
        throw createError({ statusCode: 409, statusMessage: 'Wait for OR3 Connect provisioning to finish before deleting your account.',
            data: { code: 'CONNECT_PROVISIONING' } });
    }
    const workspaces = db.prepare(`SELECT w.id,w.owner_user_id,w.deleted,w.created_at,m.user_id,m.role,m.id membership,
        u.id active_user FROM workspaces w LEFT JOIN workspace_members m ON m.workspace_id=w.id
        LEFT JOIN users u ON u.id=m.user_id AND NOT EXISTS (SELECT 1 FROM closed_users c WHERE c.user_id=u.id)
        WHERE w.owner_user_id=? OR EXISTS (SELECT 1 FROM workspace_members me WHERE me.workspace_id=w.id AND me.user_id=?)
        ORDER BY w.id,m.user_id`).all(userId, userId) as Array<{ id: string; owner_user_id: string; deleted: number;
            user_id: string | null; role: string | null; active_user: string | null }>;
    check(!db.prepare(`SELECT 1 FROM workspace_members m LEFT JOIN workspaces w ON m.workspace_id=w.id
        WHERE m.user_id=? AND w.id IS NULL LIMIT 1`).get(userId));
    const privateWorkspaceIds: string[] = [], memberWorkspaceIds: string[] = [];
    const transfers = new Map<string, string>();
    for (const [id, rows] of Map.groupBy(workspaces, w => w.id)) {
        const first = rows[0]!;
        check(safeId.test(id) && id !== 'or3-generations-v1' && id !== 'template-media' && first.owner_user_id);
        if (first.deleted === 1 && first.owner_user_id === userId && first.user_id === null) {
            privateWorkspaceIds.push(id);
            continue;
        }
        check(rows.some(row => row.active_user === first.owner_user_id && row.role === 'owner'));
        if (first.owner_user_id === userId) {
            if (rows.length === 1) {
                privateWorkspaceIds.push(id);
                continue;
            }
            // Match the provider's removeMember semantics. Never elevate an editor
            // or viewer. Ordering by user ID makes selection stable across retries.
            const successor = rows.find(row => row.role === 'owner' && row.active_user && row.active_user !== userId);
            if (!successor?.active_user) {
                throw createError({ statusCode: 409, statusMessage: 'Transfer ownership of shared workspaces before deleting your account.',
                    data: { code: 'OWNERSHIP_TRANSFER_REQUIRED' } });
            }
            transfers.set(id, successor.active_user);
        }
        memberWorkspaceIds.push(id);
    }
    const scope: ClosureScope = { privateWorkspaceIds, sharedWorkspaceIds: [], memberWorkspaceIds,
        revision: digest([userId, identity, workspaces]) };
    return { scope, transfers };
}

export function assertPrivateTarget(db: ClosureDb, userId: string, workspaceId: string, requestId: string) {
    check(db.prepare(`SELECT 1 FROM closed_workspaces c JOIN closed_users u ON c.user_id=u.user_id AND c.request_id=u.request_id
        JOIN workspaces w ON w.id=c.workspace_id AND w.owner_user_id=u.user_id AND w.deleted=1
        WHERE c.workspace_id=? AND c.user_id=? AND c.request_id=? AND u.finalized=0
        AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id=w.id)`).get(workspaceId, userId, requestId));
}

export function assertClosureFenced(db: ClosureDb, principal: ClosurePrincipal, scope: ClosureScope, requestId: string) {
    check(db.prepare(`SELECT 1 FROM closed_users WHERE request_id=? AND user_id=? AND identity_digest=?
        AND revision=? AND scope_digest=? AND finalized=0`).get(requestId, principal.userId,
        closureIdentityDigest(principal.providerId, principal.providerUserId), scope.revision, scopeDigest(scope)));
    check(!db.prepare(`SELECT 1 FROM workspace_members WHERE user_id=?`).get(principal.userId));
    for (const id of scope.privateWorkspaceIds) assertPrivateTarget(db, principal.userId, id, requestId);
}

interface TemplateMedia { id: string; hash: string; workspaceId: string; sizeBytes: number; mime: string }
export function closureTemplateMedia(db: ClosureDb, principal: ClosurePrincipal, scope: ClosureScope, requestId: string) {
    assertClosureFenced(db, principal, scope, requestId);
    return db.prepare(`SELECT t.workspace_id workspaceId,t.id,t.hash,t.size_bytes sizeBytes,t.mime
        FROM closed_template_media t JOIN closed_workspaces c ON c.workspace_id=t.workspace_id
        WHERE c.request_id=? AND c.user_id=? ORDER BY t.id`).all(requestId, principal.userId) as TemplateMedia[];
}

function captureTemplateMedia(db: ClosureDb, workspaceId: string) {
    const row = db.prepare('SELECT value FROM workspace_template_records WHERE key=?').get('pub:' + workspaceId) as { value: string } | undefined;
    if (!row?.value) return;
    const data = JSON.parse(row.value) as { media?: Record<string, TemplateMedia> };
    check(data.media && typeof data.media === 'object' && !Array.isArray(data.media));
    for (const [hash, ref] of Object.entries(data.media)) {
        check(/^[0-9a-f]{64}$/.test(hash) && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ref.id)
            && Number.isSafeInteger(ref.sizeBytes) && ref.sizeBytes > 0 && ref.sizeBytes <= 1_500_000 && ['image/webp', 'image/gif'].includes(ref.mime));
        check(!db.prepare(`SELECT 1 FROM workspace_template_records p, json_each(p.value,'$.media') m
            WHERE substr(p.key,1,4)='pub:' AND p.key<>? AND json_extract(m.value,'$.id')=? LIMIT 1`).get('pub:' + workspaceId, ref.id));
        db.prepare('INSERT INTO closed_template_media(id,workspace_id,hash,mime,size_bytes) VALUES(?,?,?,?,?)')
            .run(ref.id, workspaceId, hash, ref.mime, ref.sizeBytes);
    }
}

function validateStorage(db: ClosureDb, workspaceId: string, keyPrefix: string) {
    check(keyPrefix.length <= 800 && (!keyPrefix || keyPrefix.endsWith('/') &&
        keyPrefix.slice(0, -1).split('/').every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== '.' && part !== '..')));
    const root = keyPrefix;
    // Never let client metadata supply the key to delete. Detect prior providers
    // and prefix changes before erasing the metadata needed for investigation.
    const bindings = db.prepare(`SELECT id AS hash,
        coalesce(json_extract(data_json,'$.storage_id'),json_extract(data_json,'$.storageId')) storage_id,
        coalesce(json_extract(data_json,'$.storage_provider_id'),json_extract(data_json,'$.storageProviderId')) provider
        FROM s_file_meta WHERE workspace_id=?
        UNION ALL SELECT hash,storage_id,NULL FROM upload_intents WHERE workspace_id=?`).iterate(workspaceId, workspaceId);
    const generation = db.prepare(`SELECT 1 FROM storage_generation_uploads WHERE workspace_id=? AND hash=? AND storage_id=?
        AND storage_provider_id='s3' AND storage_id=?||namespace_id||'/'||workspace_id||'/'||generation_id||'/'||hash`);
    for (const row of bindings) {
        const { hash, storage_id: key, provider } = row as { hash: string; storage_id: string | null; provider: string | null };
        if (key === null || key === '') continue;
        check(!provider || provider === 's3');
        const hex = hash.toLowerCase().replace(/^(sha256|md5):/, '');
        check(/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(hex));
        const canonical = (hex.length === 32 ? 'md5:' : 'sha256:') + hex;
        check(key === root + workspaceId + '/' + canonical || generation.get(workspaceId, hex, key, root + 'or3-generations-v1/'));
    }
    check(!db.prepare("SELECT 1 FROM storage_object_generations WHERE workspace_id=? AND storage_provider_id<>'s3'").get(workspaceId));
}

/** In the same immediate transaction as the request and authorization fence.
 * No external effects. The entire private cursor scope is retired together,
 * so no surviving workspace loses a sequence number or snapshot. */
export function acceptClosure(db: ClosureDb, principal: ClosurePrincipal, scope: ClosureScope, requestId: string, keyPrefix = '') {
    const { userId, providerId, providerUserId } = principal;
    check(db.inTransaction && requestId);
    const current = inventory(db, principal);
    check(scopeDigest(current.scope) === scopeDigest(scope));
    for (const id of scope.privateWorkspaceIds) {
        validateStorage(db, id, keyPrefix);
        check(!db.prepare(`SELECT 1 FROM connect_environments WHERE workspace_id=? AND user_id<>?
            AND NOT (status='revoked' AND hostname='' AND tunnel_id='' AND dns_record_id=''
                AND tunnel_secret_ciphertext IS NULL AND access_credential_ciphertext='' AND relay_authenticator IS NULL)`).get(id, userId));
    }

    for (const [workspaceId, successor] of current.transfers) {
        check(db.prepare('UPDATE workspaces SET owner_user_id=? WHERE id=? AND owner_user_id=?')
            .run(successor, workspaceId, userId).changes === 1);
    }
    // Remove personal access on all workspaces without rewriting a surviving workspace's content.
    db.prepare('DELETE FROM workspace_members WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM admin_users WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM sync_observations WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM device_cursors WHERE owner_user_id=?').run(userId);
    db.prepare('DELETE FROM auth_invites WHERE accepted_user_id=? OR invited_by_user_id=?').run(userId, userId);
    db.prepare('DELETE FROM signup_invites WHERE user_id=? OR (accepted_provider=? AND accepted_provider_user_id=?)')
        .run(userId, providerId, providerUserId);
    db.prepare('DELETE FROM background_admission_cancels WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM background_jobs WHERE user_id=?').run(userId);
    db.prepare(`DELETE FROM workspace_template_records WHERE key IN ('pending:'||?,'signup:'||?)
        OR instr(key,'use:'||?||':')=1 OR instr(key,'seed:use:'||?||':')=1 OR instr(key,'lease:use:'||?||':')=1`)
        .run(userId, userId, userId, userId, userId);
    db.prepare(`DELETE FROM connect_device_authorizations WHERE approved_user_id=?
        OR environment_id IN (SELECT id FROM connect_environments WHERE user_id=?)`).run(userId, userId);
    // Retain authenticated relay IDs and respect any live provisioning lease until reconciliation.
    db.prepare(`UPDATE connect_environments SET status='revoking',access_credential_ciphertext='',
        control_token_hash=lower(hex(randomblob(32))),tunnel_secret_ciphertext=NULL,lifecycle_next_attempt_at=0,updated_at=?
        WHERE user_id=? AND status<>'revoked'`).run(Date.now(), userId);
    db.prepare('UPDATE users SET email=NULL, display_name=NULL,active_workspace_id=NULL WHERE id=?').run(userId);
    db.prepare('DELETE FROM auth_accounts WHERE user_id=?').run(userId);
    db.prepare('INSERT INTO closed_users(user_id,request_id,revision,identity_digest,scope_digest) VALUES(?,?,?,?,?)')
        .run(userId, requestId, scope.revision, closureIdentityDigest(providerId, providerUserId), scopeDigest(scope));
    eraseClosureWebhooks(db, userId);

    for (const id of scope.privateWorkspaceIds) {
        db.prepare('UPDATE users SET active_workspace_id=NULL WHERE active_workspace_id=?').run(id);
        db.prepare(`UPDATE workspaces SET deleted=1,deleted_at=coalesce(deleted_at,unixepoch()),name='Closed',description=NULL WHERE id=?`).run(id);
        db.prepare('DELETE FROM background_jobs WHERE id IN (SELECT job_id FROM background_job_controls WHERE workspace_id=?)').run(id);
        db.prepare('DELETE FROM connect_device_authorizations WHERE approved_workspace_id=?').run(id);
        for (const table of contentTables) db.prepare(`DELETE FROM ${table} WHERE workspace_id=?`).run(id);
        db.prepare('DELETE FROM chat_history_revisions WHERE workspace_id=?').run(id);
        db.prepare(`UPDATE upload_intents SET status='cancelled',reserved_bytes=0,cancelled_at=unixepoch()
            WHERE workspace_id=? AND status='active'
            AND NOT EXISTS (SELECT 1 FROM storage_generation_uploads u WHERE u.intent_id=upload_intents.id)`).run(id);
        db.prepare('INSERT INTO closed_workspaces(workspace_id,user_id,request_id) VALUES(?,?,?)').run(id, userId, requestId);
        captureTemplateMedia(db, id);
        db.prepare(`DELETE FROM workspace_template_records WHERE key IN
            ('pub:'||?1,'page:'||?1,'setup:'||?1,'views:'||?1,'starts:'||?1,'created:'||?1,'signups:'||?1,'block:'||?1,'default-setup:'||?1)
            OR (substr(key,1,5)='slug:' AND value=?1)`).run({ 1: id });
    }
    assertClosureFenced(db, principal, scope, requestId);
}

/** Only after verified S3 removal, external revocation and subscription settlement.
 * The surviving opaque IDs, generation claims and receipts prevent replay. */
export function finishClosure(db: ClosureDb, principal: ClosurePrincipal, scope: ClosureScope, requestId: string) {
    check(db.inTransaction);
    assertClosureFenced(db, principal, scope, requestId);
    const { userId } = principal;
    check(!db.prepare(`SELECT 1 FROM connect_environments WHERE user_id=? AND
        (status<>'revoked' OR tunnel_id<>'' OR dns_record_id<>'' OR access_credential_ciphertext<>'' OR tunnel_secret_ciphertext IS NOT NULL)`).get(userId));
    for (const id of scope.privateWorkspaceIds) {
        check(!db.prepare("SELECT 1 FROM storage_object_generations WHERE workspace_id=? AND state<>'deleted'").get(id));
        check(!db.prepare("SELECT 1 FROM storage_generation_uploads WHERE workspace_id=? AND state NOT IN ('abandoned','materialized')").get(id));
        db.prepare(`DELETE FROM upload_intents WHERE workspace_id=?
            AND NOT EXISTS (SELECT 1 FROM storage_generation_uploads u WHERE u.intent_id=upload_intents.id)`).run(id);
        db.prepare('DELETE FROM retained_storage WHERE workspace_id=?').run(id);
        db.prepare('DELETE FROM storage_usage WHERE workspace_id=?').run(id);
        db.prepare('DELETE FROM closed_template_media WHERE workspace_id=?').run(id);
        check(db.prepare('DELETE FROM workspaces WHERE id=? AND owner_user_id=? AND deleted=1').run(id, userId).changes === 1);
    }
    check(!db.prepare('SELECT 1 FROM workspaces WHERE owner_user_id=?').get(userId));
    db.prepare('DELETE FROM connect_environments WHERE user_id=?').run(userId);
    check(db.prepare('DELETE FROM users WHERE id=?').run(userId).changes === 1);
    check(db.prepare('UPDATE closed_users SET finalized=1 WHERE user_id=? AND request_id=?').run(userId, requestId).changes === 1);
}
