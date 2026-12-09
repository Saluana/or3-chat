import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

// Real browser IndexedDB, capture/outbox/subscription, authenticated gateway,
// SQLite and filesystem storage. Only the network faults are synthetic.
// Failure inventory: offline retry exhaustion, loss of durable upload intent,
// reload loss, lost ACK duplicate version, live-claim theft, crashed-owner stall.
test.setTimeout(120_000);
test.beforeAll(() => expect(process.env.OR3_FILE_BACKUP_E2E_DIR).toMatch(/^\/tmp\/or3-file-backup-cloud-/));

async function openWorkspace(page: Page, create = true) {
    const origin = String(test.info().project.use.baseURL);
    const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
    if (create) {
        const login = await page.request.post('/api/basic-auth/sign-in', { headers,
            data: { email: 'file-backup@example.test', password: 'DisposableBackupSuite!123' } });
        expect(login.ok(), await login.text()).toBe(true);
        const workspace = await page.request.post('/api/workspaces', { headers, data: { name: `Sync recovery ${randomUUID()}` } });
        expect(workspace.ok(), await workspace.text()).toBe(true);
        const activate = await page.request.post('/api/workspaces/active', { headers, data: { id: (await workspace.json()).id } });
        expect(activate.ok(), await activate.text()).toBe(true);
    }
    const session = await (await page.request.get('/api/auth/session')).json();
    const workspaceId: string = session.session.workspace.id;
    let initialPullComplete = false;
    page.on('framenavigated', frame => {
        if (frame === page.mainFrame()) initialPullComplete = false;
    });
    page.on('response', response => {
        const request = response.request();
        if (!response.ok() || request.method() !== 'POST' || !/\/api\/sync\/pull(?:\?|$)/.test(response.url())) return;
        try {
            if (request.postDataJSON()?.scope?.workspaceId === workspaceId) initialPullComplete = true;
        } catch { /* Ignore an unrelated or malformed response. */ }
    });
    await page.goto('/');
    // Vite can reload the cold page while optimizing dependencies. Find the
    // module URL in the current document, not in its predecessor's requests.
    let clientUrl = '';
    await expect.poll(async () => {
        try {
            const state = await page.evaluate(async () => {
                const url = performance.getEntriesByType('resource')
                    .findLast(entry => /\/db\/client\.ts(?:\?|$)/.test(entry.name))?.name;
                return url ? { url, workspaceId: (await import(url)).getActiveWorkspaceId() } : null;
            });
            if (state) clientUrl = state.url;
            return state?.workspaceId ?? null;
        } catch (error) {
            if (error instanceof Error && error.message.includes('Execution context was destroyed')) return null;
            throw error;
        }
    }, { timeout: 30_000 }).toBe(workspaceId);
    // A selected DB is available before the lazy sync plugin installs capture.
    // Bootstrap pulls begin only after capture is attached for this workspace.
    if (create) await expect.poll(() => initialPullComplete, { timeout: 30_000 }).toBe(true);
    return { clientUrl, workspaceId, headers };
}

async function serverChanges(page: Page, workspaceId: string, headers: Record<string, string>) {
    const fields = { scope: { workspaceId }, cursor: 0, limit: 1000,
        historyIncarnationCapability: 'incarnation-v1', unavailableRecordCapability: 'unavailable-v1',
        workspaceItemCapability: 'v1', fileKindCapability: 'v1' };
    const discovery = await page.request.post('/api/sync/pull', { headers,
        data: { ...fields, historyIncarnation: null } });
    expect(discovery.ok(), await discovery.text()).toBe(true);
    const { historyIncarnation } = await discovery.json();
    expect(historyIncarnation).toMatch(/^[\x00-\x7f]{1,128}$/);
    const response = await page.request.post('/api/sync/pull', { headers,
        data: { ...fields, historyIncarnation } });
    expect(response.ok(), await response.text()).toBe(true);
    const result = await response.json();
    expect(result.historyIncarnation).toBe(historyIncarnation);
    expect(result.requiresSnapshot).toBe(false);
    expect(result.unavailable ?? []).toEqual([]);
    return result.changes as Array<{ pk: string; stamp: { opId: string }; serverVersion: number; payload: any }>;
}

test('offline edits and original upload survive a closed tab and converge automatically', async ({ page, context }, info) => {
    const { clientUrl, workspaceId, headers } = await openWorkspace(page);
    await page.evaluate(async ({ url, workspaceId }) => {
        await (await import(new URL('../core/storage/file-policy.ts', url).href)).loadFilePolicy(workspaceId);
    }, { url: clientUrl, workspaceId });
    await context.setOffline(true);
    const local = await page.evaluate(async url => {
        const { getDb } = await import(url);
        const { setKvByName } = await import(new URL('./kv.ts', url).href);
        const { createOrRefFile } = await import(new URL('./files.ts', url).href);
        const names: string[] = [];
        for (let i = 0; i < 7; i++) {
            const name = `sync-regression:${i}`; names.push(name);
            await setKvByName(name, `offline value ${i}`);
        }
        const file = await createOrRefFile(new File(['original saved while offline'], 'offline.txt', { type: 'text/plain' }), 'offline.txt');
        await new Promise(resolve => setTimeout(resolve, 20_000));
        return { names, hash: file.hash, pending: await getDb().pending_ops.count(),
            transfers: await getDb().file_transfers.toArray() };
    }, clientUrl);
    expect(local.pending).toBeGreaterThanOrEqual(7);
    expect(local.transfers.some((row: any) => row.hash === local.hash && row.attempts === 0)).toBe(true);
    await page.close();
    await context.setOffline(false);
    const recovered = await context.newPage();
    const reopened = await openWorkspace(recovered, false);
    await expect.poll(() => recovered.evaluate(async ({ url, hash }) => {
        const db = (await import(url)).getDb();
        return { pending: await db.pending_ops.count(), remote: Boolean((await db.file_meta.get(hash))?.storage_id) };
    }, { url: reopened.clientUrl, hash: local.hash }), { timeout: 30_000 }).toEqual({ pending: 0, remote: true });
    const changes = await serverChanges(recovered, workspaceId, headers);
    const records = changes.filter(change => change.payload?.name?.startsWith('sync-regression:'));
    expect(records.map(row => ({ name: row.payload.name, value: row.payload.value }))
        .sort((a, b) => a.name.localeCompare(b.name))).toEqual(
        Array.from({ length: 7 }, (_, index) => ({ name: `sync-regression:${index}`, value: `offline value ${index}` })));
    expect(new Set(records.map(row => row.stamp.opId)).size).toBe(7);
    const downloaded = await recovered.evaluate(async ({ url, hash }) => {
        const queue = (await import(new URL('../core/storage/transfer-queue.ts', url).href)).getStorageTransferQueue();
        // Remove the disposable local cache so this assertion reads the real
        // filesystem original through presign, HTTP and hash verification.
        await (await import(url)).getDb().file_blobs.delete(hash);
        return (await queue.ensureDownloadedBlob(hash))?.text();
    }, { url: reopened.clientUrl, hash: local.hash });
    expect(downloaded).toBe('original saved while offline');
    const receiptPath = info.outputPath('recovery-receipt.json');
    await writeFile(receiptPath, JSON.stringify({ workspaceId, local, serverRecords: records, downloaded }, null, 2));
    await info.attach('recovery-receipt', { path: receiptPath, contentType: 'application/json' });
    await recovered.screenshot({ path: info.outputPath('recovered.png'), fullPage: true });
});

test('a second tab recovers a crashed push owner after a committed response is lost', async ({ page, context }, info) => {
    // Exercise slow sync startup: the DB can become active before its lazy
    // module loads, but the simulated user write must wait for capture.
    let delayedStartup = false;
    await page.route('**/core/sync/client-sync-engine.ts*', async route => {
        delayedStartup = true;
        await new Promise(resolve => setTimeout(resolve, 3500));
        await route.continue();
    });
    const { clientUrl, workspaceId, headers } = await openWorkspace(page);
    expect(delayedStartup).toBe(true);
    let committed!: (value: any) => void;
    const receipt = new Promise<any>(resolve => { committed = resolve; });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/sync/push', async route => {
        const batch = route.request().postDataJSON();
        if (!batch.ops.some((row: any) => row.payload?.name === 'sync-crash-race')) {
            await route.continue();
            return;
        }
        const response = await route.fetch();
        committed({ response: await response.json(), batch: route.request().postDataJSON() });
        await held;
        await route.fulfill({ response }).catch(() => {});
    });
    try {
        await page.evaluate(async url => {
            await (await import(new URL('./kv.ts', url).href)).setKvByName('sync-crash-race', 'persisted exactly once');
        }, clientUrl);
        const first = await receipt;
        expect(first.response.results[0].success).toBe(true);
        const op = first.batch.ops.find((row: any) => row.payload?.name === 'sync-crash-race');
        expect(op).toBeTruthy();
        const peer = await context.newPage();
        const opened = await openWorkspace(peer, false);
        // A live lease must survive another manager starting against the same DB.
        await new Promise(resolve => setTimeout(resolve, 1200));
        const claim = await peer.evaluate(async ({ url, opId }) => {
            const row = (await (await import(url)).getDb().pending_ops.toArray()).find((row: any) => row.stamp.opId === opId);
            return { status: row?.status, expiresAt: row?.claimExpiresAt };
        }, { url: opened.clientUrl, opId: op.stamp.opId });
        expect(claim.status).toBe('in_flight');
        expect(claim.expiresAt).toBeGreaterThan(Date.now());
        const cdp = await context.newCDPSession(page);
        const crashedAt = Date.now();
        const crashed = page.waitForEvent('crash');
        // Chromium cannot reply to the command after terminating its renderer.
        void cdp.send('Page.crash').catch(() => {});
        await crashed;
        release();
        await page.close();
        // Real 60s claim expiry: the already-open peer must wake without reload or
        // manual retry. Its idempotent resend must reuse the committed op/version.
        await expect.poll(() => peer.evaluate(async url => (await import(url)).getDb().pending_ops.count(), opened.clientUrl),
            { timeout: 70_000, intervals: [250, 1000] }).toBe(0);
        const recoveredAt = Date.now();
        expect(recoveredAt).toBeGreaterThanOrEqual(claim.expiresAt);
        const matches = (await serverChanges(peer, workspaceId, headers)).filter(change => change.stamp.opId === op.stamp.opId);
        expect(matches).toHaveLength(1);
        expect(matches[0]!.serverVersion).toBe(first.response.results.find((row: any) => row.opId === op.stamp.opId).serverVersion);
        expect(matches[0]!.payload.value).toBe('persisted exactly once');
        const receiptPath = info.outputPath('crash-race-receipt.json');
        await writeFile(receiptPath, JSON.stringify({ workspaceId, first, canonical: matches, claim, crashedAt, recoveredAt }, null, 2));
        await info.attach('crash-race-receipt', { path: receiptPath, contentType: 'application/json' });
        await peer.screenshot({ path: info.outputPath('crash-recovered.png'), fullPage: true });
    } finally { release(); }
});

// Failure inventory (user recovery): failed changes invisible to normal users;
// raw provider errors or payloads shown; retry/discard acting on another
// workspace; unconfirmed or content-deleting discard; a retry that bypasses the
// authorized gateway or applies twice; local backup blocked while Cloud cannot
// drain; a stale list surviving a workspace switch.
test('a normal user recovers failed changes from the workspace sync view', async ({ page, context }, info) => {
    test.setTimeout(180_000);
    await context.addInitScript(() => {
        Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true });
    });
    const { clientUrl, workspaceId, headers } = await openWorkspace(page);
    // Onboarding can cover the sync controls, but it is not part of this recovery journey.
    const welcome = page.getByRole('button', { name: 'Dismiss welcome', exact: true });
    await page.addLocatorHandler(welcome, () => welcome.click(), { times: 1 });
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 30_000 });
    const outbox = (target: Page, url: string, name: string) => target.evaluate(async ({ url, name }) =>
        (await (await import(url)).getDb().pending_ops.toArray())
            .filter((row: any) => row.payload?.name === name)
            .map((row: any) => ({ id: row.id, status: row.status })), { url, name });
    const localValue = (target: Page, url: string, name: string) => target.evaluate(async ({ url, name }) =>
        (await (await import(new URL('./kv.ts', url).href)).getKvByName(name))?.value ?? null, { url, name });
    await expect.poll(() => page.evaluate(async url => (await (await import(url)).getDb().pending_ops.toArray())
        .filter((row: any) => !['applied', 'discarded'].includes(row.status)).length, clientUrl), { timeout: 30_000 }).toBe(0);

    const names = ['sync-recovery-retry', 'sync-recovery-discard', 'sync-recovery-switch'];
    let rejecting = true;
    // The real gateway is reachable; only these records are rejected, as a
    // server-side validation failure would be.
    await context.route('**/api/sync/push', async route => {
        const batch = route.request().postDataJSON();
        if (!rejecting || !batch.ops.some((row: any) => names.includes(row.payload?.name))) {
            await route.continue();
            return;
        }
        expect(batch.historyIncarnationCapability).toBe('incarnation-v1');
        expect(batch.historyIncarnation).toMatch(/^[\x00-\x7f]{1,128}$/);
        await route.fulfill({ json: { historyIncarnation: batch.historyIncarnation, serverVersion: 0, results: batch.ops.map((row: any) => ({
            opId: row.stamp.opId, success: false, error: 'Rejected by fixture: secret-detail', errorCode: 'VALIDATION_ERROR',
        })) } });
    });
    await page.evaluate(async url => {
        const { setKvByName } = await import(new URL('./kv.ts', url).href);
        await setKvByName('sync-recovery-retry', 'retry value kept in this browser');
        await setKvByName('sync-recovery-discard', 'discard value kept in this browser');
    }, clientUrl);
    for (const name of names.slice(0, 2)) {
        await expect.poll(() => outbox(page, clientUrl, name), { timeout: 30_000 })
            .toEqual([expect.objectContaining({ status: 'failed_permanent' })]);
    }

    // Discoverable from the permanent-failure notification.
    await page.getByRole('button', { name: 'Notifications' }).click();
    await page.getByRole('button', { name: 'Review sync' }).first().click();
    const view = page.locator('#dashboard-workspace-sync-container');
    await expect(view.getByText('2 changes need attention')).toBeVisible({ timeout: 30_000 });
    const item = (name: string) => view.getByRole('listitem').filter({ hasText: name });
    await expect(item('sync-recovery-retry')).toContainText('The server didn’t accept this change.');
    await expect(view.getByText(/secret-detail|discard value kept/)).toHaveCount(0);

    // A local copy is available while Cloud cannot drain the queue.
    const download = page.waitForEvent('download');
    await view.getByRole('button', { name: 'Save copy', exact: true }).click();
    const backupPath = info.outputPath('browser-copy.or3.jsonl');
    await (await download).saveAs(backupPath);
    const backup = await readFile(backupPath, 'utf8');
    expect(backup).toContain('retry value kept in this browser');
    expect(backup).toContain('discard value kept in this browser');
    await expect(view.getByRole('status').filter({ hasText: 'Browser copy saved' })).toBeVisible();

    // Discard needs an explicit second step and never removes local content.
    await item('sync-recovery-discard').getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(item('sync-recovery-discard')).toContainText('stays saved in this browser');
    await expect(item('sync-recovery-discard').getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    expect(await outbox(page, clientUrl, 'sync-recovery-discard')).toEqual([expect.objectContaining({ status: 'failed_permanent' })]);
    await item('sync-recovery-discard').getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(await outbox(page, clientUrl, 'sync-recovery-discard')).toEqual([expect.objectContaining({ status: 'failed_permanent' })]);
    await item('sync-recovery-discard').getByRole('button', { name: 'Discard', exact: true }).click();
    await item('sync-recovery-discard').getByRole('button', { name: 'Discard change', exact: true }).click();
    await expect(item('sync-recovery-discard')).toHaveCount(0);
    expect(await outbox(page, clientUrl, 'sync-recovery-discard')).toEqual([expect.objectContaining({ status: 'discarded' })]);
    expect(await localValue(page, clientUrl, 'sync-recovery-discard')).toBe('discard value kept in this browser');

    // A retry from another tab goes through the authorized gateway once, and
    // this tab's list follows the shared outbox instead of keeping a stale row.
    rejecting = false;
    const peer = await context.newPage();
    const opened = await openWorkspace(peer, false);
    expect(opened.workspaceId).toBe(workspaceId);
    await peer.goto('/chat?dashboard=workspaces&page=sync');
    const peerView = peer.locator('#dashboard-workspace-sync-container');
    await peerView.getByRole('listitem').filter({ hasText: 'sync-recovery-retry' })
        .getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(item('sync-recovery-retry')).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => outbox(page, clientUrl, 'sync-recovery-retry'), { timeout: 30_000 }).toEqual([]);
    await expect(view.getByText('No changes waiting to sync')).toBeVisible({ timeout: 30_000 });
    // The discarded local change was never uploaded, so an empty queue must
    // not promise that every browser change exists on the server.
    await expect(view.getByText('Every change saved in this browser has synced.')).toHaveCount(0);
    await peer.close();
    const server = await serverChanges(page, workspaceId, headers);
    const retried = server.filter(change => change.payload?.name === 'sync-recovery-retry');
    expect(retried.map(change => change.payload.value)).toEqual(['retry value kept in this browser']);
    expect(server.filter(change => change.payload?.name === 'sync-recovery-discard')).toEqual([]);

    // Switching workspace replaces the list; the old workspace's failure is untouched.
    rejecting = true;
    await page.evaluate(async url => {
        await (await import(new URL('./kv.ts', url).href)).setKvByName('sync-recovery-switch', 'switch value');
    }, clientUrl);
    await expect.poll(() => outbox(page, clientUrl, 'sync-recovery-switch'), { timeout: 30_000 })
        .toEqual([expect.objectContaining({ status: 'failed_permanent' })]);
    await expect(item('sync-recovery-switch')).toBeVisible();
    const other = await page.request.post('/api/workspaces', { headers, data: { name: `Sync recovery other ${randomUUID()}` } });
    expect(other.ok(), await other.text()).toBe(true);
    const otherId = (await other.json()).id as string;
    const activated = await page.request.post('/api/workspaces/active', { headers, data: { id: otherId } });
    expect(activated.ok(), await activated.text()).toBe(true);
    await page.evaluate(async url => {
        const { useSessionContext } = await import(new URL('../composables/auth/useSessionContext.ts', url).href);
        await useSessionContext().refresh();
    }, clientUrl);
    await expect.poll(() => page.evaluate(async url => (await import(url)).getActiveWorkspaceId(), clientUrl), { timeout: 30_000 }).toBe(otherId);
    await expect(item('sync-recovery-switch')).toHaveCount(0);
    await expect(view.getByText('No changes waiting to sync')).toBeVisible({ timeout: 30_000 });
    const original = await page.evaluate(async ({ url, workspaceId }) =>
        (await (await import(url)).createWorkspaceDb(workspaceId).pending_ops.toArray())
            .filter((row: any) => row.payload?.name === 'sync-recovery-switch').map((row: any) => row.status), { url: clientUrl, workspaceId });
    expect(original).toEqual(['failed_permanent']);

    const receiptPath = info.outputPath('sync-recovery-view-receipt.json');
    await writeFile(receiptPath, JSON.stringify({
        workspaceId, otherWorkspaceId: otherId, serverRetried: retried,
        discarded: await page.evaluate(async ({ url, workspaceId }) =>
            (await (await import(url)).createWorkspaceDb(workspaceId).pending_ops.toArray())
                .filter((row: any) => row.payload?.name === 'sync-recovery-discard').map((row: any) => row.status), { url: clientUrl, workspaceId }),
        originalWorkspaceAfterSwitch: original, browserCopyBytes: backup.length,
    }, null, 2));
    await info.attach('sync-recovery-view-receipt', { path: receiptPath, contentType: 'application/json' });
    await page.screenshot({ path: info.outputPath('sync-recovery-view.png'), fullPage: true });
});

for (const eviction of [false, true]) {
    test(`a first-sync document link ${eviction ? 'recovers once after a backup evicts its save point' : 'resumes from its save point after an offline tab restart'}`, async ({ page, browser }) => {
        const origin = String(test.info().project.use.baseURL);
        const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
        const login = await page.request.post('/api/basic-auth/sign-in', { headers,
            data: { email: 'file-backup@example.test', password: 'DisposableBackupSuite!123' } });
        expect(login.ok(), await login.text()).toBe(true);
        const created = await page.request.post('/api/workspaces', { headers,
            data: { name: `First-sync save point ${randomUUID()}` } });
        expect(created.ok(), await created.text()).toBe(true);
        const workspaceId: string = (await created.json()).id;
        const active = await page.request.post('/api/workspaces/active', { headers, data: { id: workspaceId } });
        expect(active.ok(), await active.text()).toBe(true);
        const scope = { workspaceId };
        const capability = { historyIncarnationCapability: 'incarnation-v1', workspaceItemCapability: 'v1' };
        const history = await page.request.post('/api/sync/pull', {
            headers, data: { scope, ...capability, historyIncarnation: null, cursor: 0, limit: 1 },
        });
        expect(history.ok(), await history.text()).toBe(true);
        const { historyIncarnation } = await history.json();
        const ids = Array.from({ length: 5 }, () => randomUUID()).sort();
        const requestedId = ids[3];
        const documentText = (text: string) => JSON.stringify({
            type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        });
        const pushDocument = (id: string, clock: number, text?: string) => {
            const now = Date.now();
            const opId = randomUUID();
            return {
                id: opId, tableName: 'posts', pk: id, operation: text === undefined ? 'delete' : 'put',
                payload: text === undefined ? undefined : {
                    id, title: 'Checkpoint document', content: documentText(text), post_type: 'doc',
                    deleted: false, created_at: Math.floor(now / 1000), updated_at: Math.floor(now / 1000), clock,
                },
                stamp: { deviceId: 'snapshot-checkpoint-e2e', opId, clock,
                    hlc: `${String(now).padStart(15, '0')}:000000:snapshot-checkpoint-e2e` },
                createdAt: now, status: 'pending', attempts: 0,
            };
        };
        const push = async (ops: ReturnType<typeof pushDocument>[]) => {
            const response = await page.request.post('/api/sync/push', {
                headers: { ...headers, 'x-or3-cloud-intent': 'mutation-incarnation-v1' },
                data: { scope, ...capability, historyIncarnation, ops },
            });
            expect(response.ok(), await response.text()).toBe(true);
            const result = await response.json();
            expect(result.results).toHaveLength(ops.length);
            for (const item of result.results) expect(item).toMatchObject({ success: true });
        };
        await push(ids.map(id => pushDocument(id, 1, 'Before interruption')));

        const context = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 } });
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const captures: { token?: string; id: string; watermark: number }[] = [];
        const restartedRequests: { token?: string }[] = [];
        let intercepted = 0;
        let paused = false;
        let restarted = false;
        const resumedStatuses: number[] = [];
        try {
            const signIn = await context.request.post('/api/basic-auth/sign-in', {
                headers, data: { email: 'file-backup@example.test', password: 'DisposableBackupSuite!123' },
            });
            expect(signIn.ok(), await signIn.text()).toBe(true);
            const activate = await context.request.post('/api/workspaces/active', { headers, data: { id: workspaceId } });
            expect(activate.ok(), await activate.text()).toBe(true);
            await context.route('**/api/sync/snapshot', async route => {
                const input = route.request().postDataJSON();
                if (input.scope.workspaceId !== workspaceId) return route.continue();
                if (restarted) restartedRequests.push({ token: input.pageToken });
                if (++intercepted === 3) {
                    paused = true;
                    await held;
                    return route.abort().catch(() => {});
                }
                return route.continue({ postData: JSON.stringify({ ...input, pageSize: 1 }) });
            });
            const watch = (tab: Page) => tab.on('response', response => {
                if (!response.url().endsWith('/api/sync/snapshot')) return;
                if (restarted) resumedStatuses.push(response.status());
                if (!response.ok()) return;
                void response.json().then(body => captures.push({
                    token: response.request().postDataJSON().pageToken,
                    id: body.snapshotId, watermark: body.highWatermark,
                })).catch(() => {});
            });
            const readRows = (tab: Page) => tab.evaluate(({ ws, all }) => new Promise<string[]>((resolve, reject) => {
                const open = indexedDB.open(`or3-db-${ws}`);
                open.onerror = () => reject(open.error);
                open.onsuccess = () => {
                    const db = open.result;
                    const request = db.transaction('current_posts', 'readonly').objectStore('current_posts').getAll();
                    request.onsuccess = () => {
                        db.close();
                        resolve(request.result.filter(row => all.includes(row.id) && !row.deleted).map(row => row.id).sort());
                    };
                    request.onerror = () => { db.close(); reject(request.error); };
                };
            }), { ws: workspaceId, all: ids });
            const url = '/docs/' + requestedId;
            const cold = await context.newPage();
            watch(cold);
            await cold.goto(url, { waitUntil: 'domcontentloaded' });
            await expect.poll(() => paused && captures.length === 2, { timeout: 30_000 }).toBe(true);
            expect(await readRows(cold)).toEqual([]);
            await expect(cold.getByRole('link', { name: 'Back to documents' })).toBeVisible();
            await expect(cold.getByTestId('workspace-bootstrap-status')).toBeVisible();
            await expect(cold).toHaveURL(origin + url);
            await context.setOffline(true);
            release();
            await cold.close();
            await push([pushDocument(requestedId, 2, 'Updated during interruption'), pushDocument(ids[0], 2)]);
            if (eviction) {
                const fields = { scope, ...capability, historyIncarnation, pageSize: 1,
                    unavailableRecordCapability: 'unavailable-v1', explorerCapability: 'v1', fileKindCapability: 'v1' };
                const headersForSnapshot = { ...headers, 'x-or3-cloud-intent': 'mutation-incarnation-v1' };
                // Native SQLite orders capture pruning by whole-second creation
                // time. Avoid tied timestamps before the backup takes slot five.
                for (let i = 0; i < 3; i++) {
                    await new Promise(resolve => setTimeout(resolve, 1030));
                    const extra = await page.request.post('/api/sync/snapshot', { headers: headersForSnapshot, data: fields });
                    expect(extra.ok(), await extra.text()).toBe(true);
                }
                await new Promise(resolve => setTimeout(resolve, 1030));
                const backup = await page.request.get('/api/workspaces/backup?workspaceId=' + workspaceId);
                expect(backup.ok(), await backup.text()).toBe(true);
            }
            restarted = true;
            await context.setOffline(false);
            const resumed = await context.newPage();
            watch(resumed);
            await resumed.goto(url, { waitUntil: 'domcontentloaded' });
            await expect.poll(() => restartedRequests.length, { timeout: 30_000 }).toBeGreaterThan(0);
            expect(restartedRequests[0].token).toBeTruthy();
            const editor = resumed.locator('[aria-label="Document body"]');
            await expect(editor).toContainText('Updated during interruption', { timeout: 30_000 });
            await expect(resumed).toHaveURL(origin + url);
            expect(await readRows(resumed)).toEqual(ids.slice(1));
            await expect.poll(() => captures.filter(capture => !capture.token).length).toBe(eviction ? 2 : 1);
            expect(new Set(captures.map(capture => capture.id)).size).toBe(eviction ? 2 : 1);
            expect(restartedRequests.filter(entry => !entry.token)).toHaveLength(eviction ? 1 : 0);
            if (eviction) {
                expect(resumedStatuses[0]).toBe(410);
                expect(resumedStatuses.filter(status => status === 410)).toHaveLength(1);
                expect(restartedRequests[1].token).toBeUndefined();
            } else {
                expect(new Set(captures.map(capture => capture.watermark)).size).toBe(1);
            }
        } finally {
            release();
            await context.close();
        }
    });
}

// Failure inventory: the sync notice covers a document this device just made,
// reopening that document waits for the download, or the link is replaced.
test('a new document stays open and editable while the first sync is still downloading', async ({ page, browser }, info) => {
    const origin = String(info.project.use.baseURL);
    const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
    const credentials = { email: 'file-backup@example.test', password: 'DisposableBackupSuite!123' };
    const login = await page.request.post('/api/basic-auth/sign-in', { headers, data: credentials });
    expect(login.ok(), await login.text()).toBe(true);
    const created = await page.request.post('/api/workspaces', { headers, data: { name: `First-sync editing ${randomUUID()}` } });
    expect(created.ok(), await created.text()).toBe(true);
    const workspaceId: string = (await created.json()).id;
    const scope = { workspaceId };
    const active = await page.request.post('/api/workspaces/active', { headers, data: { id: workspaceId } });
    expect(active.ok(), await active.text()).toBe(true);
    const capability = { historyIncarnationCapability: 'incarnation-v1', workspaceItemCapability: 'v1' };
    const history = await page.request.post('/api/sync/pull', {
        headers, data: { scope, ...capability, historyIncarnation: null, cursor: 0, limit: 1 },
    });
    expect(history.ok(), await history.text()).toBe(true);
    const { historyIncarnation } = await history.json();
    const now = Date.now();
    const seeded = await page.request.post('/api/sync/push', {
        headers: { ...headers, 'x-or3-cloud-intent': 'mutation-incarnation-v1' },
        data: { scope, ...capability, historyIncarnation, ops: Array.from({ length: 4 }, () => {
            const [id, opId] = [randomUUID(), randomUUID()];
            return {
                id: opId, tableName: 'posts', pk: id, operation: 'put', createdAt: now, status: 'pending', attempts: 0,
                payload: { id, title: 'Existing document', content: '{"type":"doc","content":[]}', post_type: 'doc',
                    deleted: false, created_at: Math.floor(now / 1000), updated_at: Math.floor(now / 1000), clock: 1 },
                stamp: { deviceId: 'first-sync-editing', opId, clock: 1, hlc: `${String(now).padStart(15, '0')}:000000:first-sync-editing` },
            };
        }) },
    });
    expect(seeded.ok(), await seeded.text()).toBe(true);

    const context = await browser.newContext({ baseURL: origin });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let intercepted = 0;
    try {
        expect((await context.request.post('/api/basic-auth/sign-in', { headers, data: credentials })).ok()).toBe(true);
        expect((await context.request.post('/api/workspaces/active', { headers, data: { id: workspaceId } })).ok()).toBe(true);
        await context.route('**/api/sync/snapshot', async route => {
            const input = route.request().postDataJSON();
            if (++intercepted >= 3) await held;
            return route.continue({ postData: JSON.stringify({ ...input, pageSize: 1 }) }).catch(() => {});
        });
        const tab = await context.newPage();
        await tab.goto('/chat', { waitUntil: 'domcontentloaded' });
        await expect.poll(() => intercepted, { timeout: 30_000 }).toBe(3);

        await tab.getByRole('button', { name: /Create a document/ }).first().click();
        await expect(tab).toHaveURL(/\/docs\/[0-9a-f-]{36}$/);
        const url = tab.url();
        const waitLink = tab.getByRole('link', { name: 'Back to documents' });
        const editor = tab.locator('[aria-label="Document body"]');
        await editor.click({ timeout: 10_000 });
        await tab.keyboard.type('Written during the first sync');
        await expect(editor).toContainText('Written during the first sync');
        await expect(waitLink).toHaveCount(0);
        await tab.screenshot({ path: info.outputPath('editing-during-first-sync.png') });

        // A direct link to the local document must not wait for the download.
        await tab.waitForTimeout(2_000);
        await tab.reload({ waitUntil: 'domcontentloaded' });
        await expect(editor).toContainText('Written during the first sync', { timeout: 20_000 });
        await expect(waitLink).toHaveCount(0);
        await expect(tab).toHaveURL(url);

        release();
        const rows = () => tab.evaluate(ws => new Promise<string[]>((resolve, reject) => {
            const open = indexedDB.open(`or3-db-${ws}`);
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
                const db = open.result;
                const request = db.transaction('current_posts', 'readonly').objectStore('current_posts').getAll();
                request.onsuccess = () => { db.close(); resolve(request.result.filter(row => row.postType === 'doc').map(row => row.title)); };
                request.onerror = () => { db.close(); reject(request.error); };
            };
        }), workspaceId);
        await expect.poll(async () => (await rows()).filter(title => title === 'Existing document').length, { timeout: 30_000 }).toBe(4);
        await expect(editor).toContainText('Written during the first sync');
        await expect(tab).toHaveURL(url);
        const localId = url.split('/').at(-1)!;
        await expect.poll(async () => (await serverChanges(page, workspaceId, headers)).some(change => change.pk === localId), { timeout: 30_000 }).toBe(true);
    } finally {
        release();
        await context.close();
    }
});
