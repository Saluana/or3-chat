import { randomBytes, randomUUID } from 'node:crypto';
import { createError } from 'h3';
import { accountIdentityBinding, assertAccountIdentitySupported, verifyAccountDeletion } from '../../auth/account-identity';
import { accountBillingBinding, requireBillingClosureReady } from './billing';
import { requireVaultClosureReady } from './secrets';
import { deletionDigest, mediaDigest } from './journal';
import type { DeletionService } from './registry';
import {
    acceptClosure, closureIdentityDigest, inspectClosureScope, installClosureGuards,
    isClosureFenced, isClosureUserFenced, type ClosurePrincipal, type ClosureScope,
} from './sqlite';
import type { Database, DeletionContext, JobDetails } from './types';

const lifetime = 5 * 60_000;
const attempts = 5;
function stale(): never {
    throw createError({ statusCode: 409, statusMessage: 'Account or confirmation changed. Review deletion again.' });
}

export function installDeletionSchema(db: Database) {
    installClosureGuards(db);
    db.transaction(() => {
        db.exec(`
            CREATE TABLE IF NOT EXISTS account_deletions (
                request_id TEXT PRIMARY KEY, accepted_at INTEGER NOT NULL,
                details_digest TEXT NOT NULL, media_digest TEXT NOT NULL DEFAULT '', details TEXT, completed_at INTEGER,
                shared_review INTEGER NOT NULL CHECK(shared_review IN (0,1)),
                identity_done INTEGER NOT NULL DEFAULT 0, billing_done INTEGER NOT NULL DEFAULT 0,
                connect_done INTEGER NOT NULL DEFAULT 0, secrets_done INTEGER NOT NULL DEFAULT 0,
                retry_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, final_pass INTEGER NOT NULL DEFAULT 0,
                lease TEXT, lease_until INTEGER, last_error TEXT,
                CHECK((completed_at IS NULL) = (details IS NOT NULL))
            ) STRICT;
            CREATE INDEX IF NOT EXISTS account_deletions_due ON account_deletions(retry_at)
                WHERE completed_at IS NULL;
            CREATE TABLE IF NOT EXISTS account_deletion_targets (
                request_id TEXT NOT NULL REFERENCES account_deletions(request_id),
                workspace_id TEXT PRIMARY KEY, checked_at INTEGER NOT NULL DEFAULT 0,
                empty_since INTEGER, legacy_done INTEGER NOT NULL DEFAULT 0,
                generations_done INTEGER NOT NULL DEFAULT 0, template_cursor INTEGER NOT NULL DEFAULT 0,
                templates_done INTEGER NOT NULL DEFAULT 0
            ) STRICT;
            CREATE INDEX IF NOT EXISTS account_deletion_target_due ON account_deletion_targets(request_id, checked_at);
            CREATE TABLE IF NOT EXISTS account_deletion_challenges (
                subject TEXT PRIMARY KEY, token_digest TEXT, context_digest TEXT, expires_at INTEGER,
                window_start INTEGER NOT NULL, previews INTEGER NOT NULL, attempts INTEGER NOT NULL
            ) STRICT;
        `);
    }).immediate();
}

function subjectDigest(subject: ClosurePrincipal) {
    return deletionDigest(JSON.stringify([subject.userId, closureIdentityDigest(subject.providerId, subject.providerUserId)]));
}

function details(context: DeletionContext, subject: ClosurePrincipal, scope: ClosureScope): JobDetails {
    if (subject.providerId !== context.providerId) stale();
    assertAccountIdentitySupported(subject.providerId);
    requireBillingClosureReady(context.billingEnabled);
    requireVaultClosureReady();
    return {
        subject: { ...subject, identityBinding: accountIdentityBinding(subject.providerId) },
        scope, billingEnabled: context.billingEnabled,
        billingBinding: accountBillingBinding(context.billingEnabled),
        vaultBinding: context.vaultBinding,
    };
}

function admission(context: DeletionContext, subject: ClosurePrincipal) {
    const db = context.getDb();
    if (!context.accepting || isClosureFenced(db, subject.providerId, subject.providerUserId) ||
        isClosureUserFenced(db, subject.userId)) stale();
    return db;
}

function throttled(): never {
    throw createError({ statusCode: 429, statusMessage: 'Too many attempts. Wait five minutes and try again.' });
}

export function createDeletionService(context: DeletionContext, wake: () => void): DeletionService {
    return {
        accepting: context.accepting,
        isClosed: userId => isClosureUserFenced(context.getDb(), userId),
        identityClosed: (providerId, providerUserId) => isClosureFenced(context.getDb(), providerId, providerUserId),
        preview(subject) {
            const db = admission(context, subject);
            return db.transaction(() => {
                const id = subjectDigest(subject);
                const now = Date.now();
                const confirmation = randomBytes(32).toString('base64url');
                const expiresAt = now + lifetime;
                const scope = inspectClosureScope(db, subject);
                const fingerprint = deletionDigest(JSON.stringify(details(context, subject, scope)));
                // A refreshed challenge may outlive its rate-limit window.
                // Only the same subject's next preview may supersede it early.
                db.prepare(`DELETE FROM account_deletion_challenges WHERE expires_at<=? OR window_start>?
                    OR (subject=? AND window_start<=?)`).run(now, now, id, now - lifetime);
                const changed = db.prepare(`INSERT INTO account_deletion_challenges
                    (subject,token_digest,context_digest,expires_at,window_start,previews,attempts) VALUES(?,?,?,?,?,1,0)
                    ON CONFLICT(subject) DO UPDATE SET token_digest=excluded.token_digest,
                    context_digest=excluded.context_digest,expires_at=excluded.expires_at,previews=previews+1
                    WHERE previews<12 AND attempts<?`).run(id, deletionDigest(confirmation), fingerprint, expiresAt, now, attempts);
                if (changed.changes !== 1) throttled();
                return {
                    providerId: subject.providerId, confirmation, expiresAt, billingEnabled: context.billingEnabled,
                    personalCount: scope.privateWorkspaceIds.length, sharedCount: scope.sharedWorkspaceIds.length,
                    membershipCount: scope.memberWorkspaceIds.length,
                };
            }).immediate();
        },
        async confirm(event, subject, input) {
            const phrase: unknown = input.phrase;
            if (phrase !== 'DELETE MY ACCOUNT') stale();
            const db = admission(context, subject);
            const id = subjectDigest(subject);
            // Consume the challenge before asynchronous password/IdP checks.
            // A different identity can neither consume nor use the challenge.
            const used = 'used:' + deletionDigest(input.confirmation);
            const challenge = db.transaction(() => {
                const now = Date.now();
                const row = db.prepare(`SELECT context_digest, expires_at, attempts
                    FROM account_deletion_challenges WHERE subject=? AND token_digest=? AND expires_at>? AND window_start<=?`)
                    .get(id, deletionDigest(input.confirmation), now, now) as
                    { context_digest: string; expires_at: number; attempts: number } | undefined;
                if (!row) stale();
                if (row.attempts >= attempts) throttled();
                db.prepare('UPDATE account_deletion_challenges SET token_digest=?, attempts=attempts+1 WHERE subject=?').run(used, id);
                return row;
            }).immediate();
            await verifyAccountDeletion(event, subject, input.reauth);
            if (db !== admission(context, subject)) stale();
            const requestId = randomUUID();
            const result = db.transaction(() => {
                // Another preview during reauthentication invalidates this request.
                const claimed = db.prepare('DELETE FROM account_deletion_challenges WHERE subject=? AND token_digest=?').run(id, used);
                if (claimed.changes !== 1) stale();
                const acceptedAt = Date.now();
                if (acceptedAt >= challenge.expires_at || acceptedAt < challenge.expires_at - lifetime) stale();
                const scope = inspectClosureScope(db, subject);
                const encoded = JSON.stringify(details(context, subject, scope));
                const digest = deletionDigest(encoded);
                if (digest !== challenge.context_digest) stale();
                const sharedReview = scope.sharedWorkspaceIds.length > 0;
                db.prepare(`INSERT INTO account_deletions
                    (request_id,accepted_at,details_digest,details,shared_review,retry_at)
                    VALUES(?,?,?,?,?,?)`).run(requestId, acceptedAt, digest, encoded, Number(sharedReview), acceptedAt);
                const add = db.prepare('INSERT INTO account_deletion_targets(request_id,workspace_id) VALUES(?,?)');
                for (const workspaceId of scope.privateWorkspaceIds) add.run(requestId, workspaceId);
                acceptClosure(db, subject, scope, requestId, context.keyPrefix);
                db.prepare('UPDATE account_deletions SET media_digest=? WHERE request_id=?').run(mediaDigest(db, requestId), requestId);
                context.journal.prepare(requestId);
                return { receipt: requestId, status: 'accepted' as const, acceptedAt, sharedReview };
            }).immediate();
            // The worker can finish this transition after an interrupted acknowledgment.
            context.journal.seal(requestId);
            wake();
            return result;
        },
    };
}
