import { randomUUID } from 'node:crypto';
import { eraseAccountIdentity } from '../../../../server/auth/account-identity';
import { accountBillingBinding, closeAccountBilling } from '../../../../server/utils/account-deletion/billing';
import { deletionDigest } from '../../../../server/utils/account-deletion/journal';
import { eraseAccountSecrets } from '../../../../server/utils/account-deletion/secrets';
import { revokeClosureConnections } from '../../../../server/utils/account-deletion/sqlite-connect';
import { assertClosureFenced, assertPrivateTarget, closureTemplateMedia, finishClosure } from '../../../../server/utils/account-deletion/sqlite';
import { eraseAccountTemplateBatch, eraseLegacyWorkspaceBatch, type LegacyWorkspaceErasure } from './account-legacy';
import { eraseAccountGenerationBatch } from '../../../../server/utils/storage/account-generations';
import type { VersionedStorageDependencies } from './versioned-runtime';
import type { DeletionContext, JobDetails } from '../../../../server/utils/account-deletion/types';

export interface WorkerContext extends DeletionContext {
    client: LegacyWorkspaceErasure['client'];
    bucket: string;
    deps: VersionedStorageDependencies;
}
interface Job {
    request_id: string;
    accepted_at: number;
    details: string;
    details_digest: string;
    attempts: number;
    final_pass: number;
    identity_done: number;
    billing_done: number;
    connect_done: number;
    secrets_done: number;
}
interface Target {
    workspace_id: string;
    empty_since: number | null;
    legacy_done: number;
    generations_done: number;
    templates_done: number;
    template_cursor: number;
}

function proof(ok: unknown): asserts ok {
    if (!ok) throw new Error('Account closure authority unavailable');
}

const leaseMs = 10 * 60_000;
const pendingTargets = '(legacy_done=0 OR generations_done=0 OR templates_done=0)';

/** One durable lease, one bounded workspace turn. An expired lease cannot
 * acknowledge any work, even when a provider request resolves late. */
export async function runDeletionTurn(context: WorkerContext) {
    const db = context.getDb();
    const token = randomUUID();
    const now = Date.now();
    const job = db.transaction(() => {
        const row = db.prepare(`SELECT * FROM account_deletions WHERE completed_at IS NULL
            AND retry_at<=? AND (lease IS NULL OR lease_until<=?) ORDER BY retry_at, request_id LIMIT 1`).get(now, now) as Job | undefined;
        if (!row) return;
        db.prepare('UPDATE account_deletions SET lease=?,lease_until=? WHERE request_id=?')
            .run(token, now + leaseMs, row.request_id);
        return row;
    }).immediate();
    if (!job) return false;
    const id = job.request_id;
    const turn: { failure: string | null; progress: boolean } = { failure: null, progress: false };
    let retryDelay = 15_000;
    const leased = () => {
        proof(db === context.getDb() && db.prepare(`SELECT 1 FROM account_deletions WHERE request_id=? AND lease=?
            AND lease_until>? AND details_digest=? AND completed_at IS NULL`).get(id, token, Date.now(), job.details_digest));
    };
    try {
        proof(job.accepted_at <= now && deletionDigest(job.details) === job.details_digest);
        const details = JSON.parse(job.details) as JobDetails;
        const { subject, scope } = details;
        const { userId } = subject;
        context.journal.seal(id);
        function fenced() {
            leased();
            context.journal.authorize(id);
            assertClosureFenced(db, subject, scope, id);
        }
        fenced();

        // Failure in one processor never suppresses revocation in another.
        async function step(label: string, work: () => Promise<void>) {
            try { fenced(); await work(); }
            catch { turn.failure ??= label; }
        }
        async function component(name: 'identity_done' | 'billing_done' | 'connect_done' | 'secrets_done', work: () => Promise<void>) {
            if (job![name]) return;
            await step(name, async () => {
                await work();
                fenced();
                db.prepare('UPDATE account_deletions SET ' + name + '=1 WHERE request_id=? AND lease=?').run(id, token);
                job![name] = 1;
                turn.progress = true;
            });
        }
        const billing = async () => {
            proof(context.billingEnabled === details.billingEnabled &&
                accountBillingBinding(details.billingEnabled) === details.billingBinding);
            await closeAccountBilling(userId, details.billingEnabled);
        };
        const secrets = async () => {
            proof(context.vaultBinding === details.vaultBinding);
            await eraseAccountSecrets(subject, scope);
        };
        await component('identity_done', () => eraseAccountIdentity(subject));
        await component('billing_done', billing);
        await component('connect_done', async () => proof(await revokeClosureConnections(db, subject, scope, id)));
        await component('secrets_done', secrets);

        fenced();
        const target = db.prepare(`SELECT * FROM account_deletion_targets WHERE request_id=? AND ${pendingTargets}
            ORDER BY checked_at,workspace_id LIMIT 1`).get(id) as Target | undefined;
        if (target) {
            const workspaceId = target.workspace_id;
            const assertFenced = () => {
                fenced();
                proof(scope.privateWorkspaceIds.includes(workspaceId));
                assertPrivateTarget(db, userId, workspaceId, id);
            };
            const update = (set: string, ...values: unknown[]) => {
                db.transaction(() => {
                    assertFenced();
                    proof(db.prepare('UPDATE account_deletion_targets SET ' + set + ' WHERE request_id=? AND workspace_id=?')
                        .run(...values, id, workspaceId).changes === 1);
                }).immediate();
            };
            update('checked_at=?', now);
            const fencedAt = Math.floor(job.accepted_at / 1000);
            const source = { workspaceId, fencedAt, assertFenced, client: context.client,
                bucket: context.bucket, keyPrefix: context.keyPrefix };
            if (!target.generations_done) await step('generations', async () => {
                assertFenced();
                const result = await eraseAccountGenerationBatch({ workspaceId, fencedAt, assertFenced, deps: context.deps });
                if (result.state === 'complete') update('generations_done=1');
                if (result.state !== 'waiting') turn.progress = true;
            });
            if (!target.legacy_done) await step('legacy', async () => {
                // A timed-out provider request invalidates a prior empty observation.
                // Clear it before awaiting I/O so a crash has the same semantics.
                if (target.empty_since !== null) update('empty_since=NULL');
                const result = await eraseLegacyWorkspaceBatch({ ...source, emptySince: target.empty_since ?? undefined });
                update('legacy_done=?,empty_since=?', Number(result.state === 'complete'), result.emptySince ?? null);
                if (result.state !== 'waiting') turn.progress = true;
            });
            if (!target.templates_done) await step('templates', async () => {
                const media = () => closureTemplateMedia(db, subject, scope, id)
                    .filter(item => item.workspaceId === workspaceId).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
                const items = media();
                const cursor = target.template_cursor;
                proof(cursor >= 0 && cursor <= items.length);
                const item = items[cursor];
                if (item) {
                    const result = await eraseAccountTemplateBatch({ ...source, media: item, assertFenced() {
                        assertFenced();
                        proof(JSON.stringify(media()[cursor]) === JSON.stringify(item));
                    } });
                    if (result.state !== 'complete') return;
                }
                update('template_cursor=?,templates_done=?', cursor + Number(!!item), Number(cursor + 1 >= items.length));
                turn.progress = true;
            });
        }
        const ready = () => {
            const totals = db.prepare(`SELECT count(*) AS n, count(*) FILTER(WHERE ${pendingTargets}) AS pending
                FROM account_deletion_targets WHERE request_id=?`).get(id) as { n: number; pending: number };
            proof(totals.n === scope.privateWorkspaceIds.length);
            return totals.pending === 0;
        };
        if (!turn.failure && ready() && job.billing_done && job.identity_done && job.connect_done && job.secrets_done) {
            // External processors may have taken days. Revisit every previously
            // completed target in a bounded final pass. A new legacy version
            // resets its quiet period before the final pass can finish.
            if (!job.final_pass && scope.privateWorkspaceIds.length) {
                db.transaction(() => {
                    fenced();
                    db.prepare(`UPDATE account_deletion_targets SET legacy_done=0,generations_done=0,
                        template_cursor=0,templates_done=0 WHERE request_id=?`).run(id);
                    db.prepare(`UPDATE account_deletions SET final_pass=1,retry_at=?,attempts=0,last_error=NULL,
                        lease=NULL,lease_until=NULL WHERE request_id=? AND lease=?`).run(Date.now(), id, token);
                }).immediate();
                return true;
            }
            // Consume the completed scan before yielding to external providers.
            // If either check fails or the process dies, recovery must revisit
            // every target before it can acknowledge deletion.
            fenced();
            if (job.final_pass) {
                proof(db.prepare(`UPDATE account_deletions SET final_pass=0
                    WHERE request_id=? AND lease=? AND completed_at IS NULL AND final_pass=1`)
                    .run(id, token).changes === 1);
            }
            await step('billing_done', billing);
            await step('secrets_done', secrets);
            proof(!turn.failure);
            db.transaction(() => {
                fenced();
                proof(ready());
                context.journal.finishing(id);
                finishClosure(db, subject, scope, id);
                db.prepare('DELETE FROM account_deletion_targets WHERE request_id=?').run(id);
                proof(db.prepare(`UPDATE account_deletions SET details=NULL, completed_at=?, last_error=NULL,
                    lease=NULL, lease_until=NULL WHERE request_id=? AND lease=?`).run(Date.now(), id, token).changes === 1);
            }).immediate();
            context.journal.seal(id);
            return true;
        }
        if (!turn.progress) retryDelay = 60_000;
    } catch { turn.failure ??= 'verification'; }
    if (turn.failure) {
        retryDelay = Math.min(3_600_000, 30_000 * 2 ** Math.min(job.attempts, 7));
        // Progress on another provider should continue even during a billing delay.
        if (turn.progress) retryDelay = 15_000;
        console.warn('[account-deletion] Retrying incomplete operation', { receipt: id, stage: turn.failure });
    }
    // No provider response text, keys, user fields or signed URLs enter logs.
    db.prepare(`UPDATE account_deletions SET lease=NULL, lease_until=NULL, retry_at=?, attempts=?, last_error=?
        WHERE request_id=? AND lease=? AND lease_until>?`)
        .run(Date.now() + retryDelay, turn.failure ? job.attempts + 1 : 0, turn.failure, id, token, Date.now());
    return true;
}
