import { uploadWorkspaceFiles } from './fixtures/workspace-upload';
import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

test.skip(process.env.PW_EXPLORER_CLOUD_PROFILE !== 'true', 'Requires the disposable Cloud gateway profile');
test.setTimeout(90_000);

test('Cloud editors can organize Files on the installed provider', async ({ page, browser }, info) => {
    const origin = new URL(info.project.use.baseURL!).origin;
    expect(new URL(origin).hostname).toBe('127.0.0.1');
    const response = await page.request.post(origin + '/api/basic-auth/sign-in', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' },
        data: { email: 'workspace-e2e@example.test', password: 'DisposableWorkspaceE2e!123' },
    });
    expect(response.ok()).toBe(true);
    await page.setViewportSize({ width: 1300, height: 900 });
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome' }), button => button.click());
    await page.goto('/chat');
    const navigation = page.getByRole('complementary', { name: 'Navigation' });
    await navigation.getByRole('button', { name: 'Files', exact: true }).click({ timeout: 45_000 });
    const files = page.getByRole('region', { name: 'Workspace Files' });
    const openFolder = files.getByRole('button', { name: 'New folder in Files' });
    await expect(openFolder).toBeVisible({ timeout: 30_000 });
    await openFolder.click();
    const folder = page.getByRole('dialog', { name: 'New folder in Files' });
    const folderName = `Cloud folder ${Date.now()}`;
    await folder.getByRole('textbox', { name: 'Folder name' }).fill(folderName);
    await folder.getByRole('button', { name: 'Create folder' }).click();
    await expect(folder).toBeHidden();
    await expect(files.getByRole('button', { name: folderName, exact: true })).toBeVisible();
    await openFolder.click();
    await folder.getByRole('textbox', { name: 'Folder name' }).fill(folderName + ' again');
    await folder.getByRole('button', { name: 'Create folder' }).click();
    await expect(folder).toBeHidden();
    await expect(files.getByRole('button', { name: folderName + ' again', exact: true })).toBeVisible();
    const peer = await browser.newContext({ baseURL: origin });
    try {
        const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
        const login = await peer.request.post('/api/basic-auth/sign-in', { headers,
            data: { email: 'workspace-e2e@example.test', password: 'DisposableWorkspaceE2e!123' } });
        expect(login.ok()).toBe(true);
        const session = await (await page.request.get('/api/auth/session')).json();
        const workspaceId = session.session.workspace.id;
        const active = await peer.request.post('/api/workspaces/active', { headers, data: { id: workspaceId } });
        expect(active.ok()).toBe(true);
        // A peer using the released protocol must receive both exact Files folders.
        await expect.poll(async () => {
            const names = new Set<string>();
            let pageToken: string | undefined;
            let historyIncarnation: string | null = null;
            do {
                const response = await peer.request.post('/api/sync/snapshot', { headers, data: {
                    scope: { workspaceId }, tables: ['kv'], pageSize: 100, pageToken, historyIncarnation,
                    historyIncarnationCapability: 'incarnation-v1', unavailableRecordCapability: 'unavailable-v1',
                    workspaceItemCapability: 'v1', fileKindCapability: 'v1',
                } });
                expect(response.ok()).toBe(true);
                const snapshot = await response.json();
                for (const { kind, payload } of snapshot.items) {
                    if (kind !== 'row' || payload?.deleted || !payload?.name?.startsWith('or3.explorer/%5B%22files%22%5D/explorer-folder-')) continue;
                    const [content, removed] = JSON.parse(payload.value);
                    const folder = JSON.parse(content);
                    if (!removed && folder.scope.kind === 'files' && folder.parent_id === null) names.add(folder.name);
                }
                historyIncarnation = snapshot.historyIncarnation;
                pageToken = snapshot.nextPageToken;
            } while (pageToken);
            return [names.has(folderName), names.has(folderName + ' again')];
        }, { timeout: 30_000 }).toEqual([true, true]);
    } finally {
        await peer.close();
    }

});

test('an Explorer backup restores folders and original bytes into a separate workspace', async ({ page }, info) => {
    const receiptPath = process.env.PW_EXPLORER_RESTORE_RECEIPT;
    test.skip(!receiptPath, 'Run the disposable gateway qualifier first.');
    test.setTimeout(210_000);
    const receipt = JSON.parse(await readFile(receiptPath!, 'utf8')) as {
        sourceWorkspace: string; survivingFolder: string; removedFolder: string; file: string; fileHash: string;
    };
    const origin = new URL(info.project.use.baseURL!).origin;
    expect(new URL(origin).hostname).toBe('127.0.0.1');
    const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
    const signedIn = await page.request.post('/api/basic-auth/sign-in', { headers,
        data: { email: 'workspace-e2e@example.test', password: 'DisposableWorkspaceE2e!123' } });
    expect(signedIn.ok()).toBe(true);
    const active = await page.request.post('/api/workspaces/active', { headers, data: { id: receipt.sourceWorkspace } });
    expect(active.ok()).toBe(true);
    const requests: string[] = [];
    page.on('request', request => requests.push(request.url()));
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome' }), button => button.click());
    await page.goto('/chat');
    await expect(page.getByRole('complementary', { name: 'Navigation' }).getByRole('button', { name: 'Files', exact: true }))
        .toBeVisible({ timeout: 100_000 });
    const dbModule = () => requests.findLast(url => /\/db\/client\.ts(?:\?|$)/u.test(url));
    await expect.poll(dbModule, { timeout: 30_000 }).toBeTruthy();
    const clientUrl = dbModule()!;
    await expect.poll(() => page.evaluate(async url => (await import(url)).getActiveWorkspaceId(), clientUrl), { timeout: 60_000 })
        .toBe(receipt.sourceWorkspace);
    const destination = await page.evaluate(async ({ clientUrl, sourceWorkspace }) => {
        const load = (path: string) => import(new URL(path, clientUrl).href);
        const [{ restoreCloudWorkspace }, { useSessionContext }, db] = await Promise.all([
            load('../utils/cloud-workspace-backup.ts'), load('../composables/auth/useSessionContext.ts'), import(clientUrl),
        ]);
        const archive = await fetch('/api/workspaces/backup?workspaceId=' + encodeURIComponent(sourceWorkspace));
        if (!archive.ok) throw new Error('Could not download the disposable source backup.');
        await restoreCloudWorkspace(await archive.blob(), useSessionContext(), () => {});
        return db.getActiveWorkspaceId() as string;
    }, { clientUrl, sourceWorkspace: receipt.sourceWorkspace });
    expect(destination).toBeTruthy();
    expect(destination).not.toBe(receipt.sourceWorkspace);

    const source = await page.request.get('/api/auth/session');
    expect((await source.json()).session.workspace.id).toBe(destination);
    const download = await page.request.post('/api/storage/presign-download', { headers,
        data: { workspace_id: destination, hash: receipt.fileHash, file_kind_capability: 'v1' } });
    expect(download.ok()).toBe(true);
    const { url } = await download.json();
    const original = await page.request.get(new URL(url, origin).href);
    expect(original.ok()).toBe(true);
    expect('sha256:' + createHash('sha256').update(await original.body()).digest('hex')).toBe(receipt.fileHash);
    await expect.poll(() => page.evaluate(async ({ clientUrl, file }) => {
        const load = (path: string) => import(new URL(path, clientUrl).href);
        const [{ readExplorerOrganization }, { captureProjectOperation }] = await Promise.all([
            load('./explorer.ts'), load('../utils/projects/operation.ts'),
        ]);
        const organization = await readExplorerOrganization(captureProjectOperation(), { kind: 'files' });
        return organization.tree.placements.get(JSON.stringify(['file', file]));
    }, { clientUrl, file: receipt.file }), { timeout: 35_000 })
        .toMatchObject({ parentId: receipt.survivingFolder, recovery: 'removed-folder' });
    await info.attach('explorer-restore-receipt', { body: JSON.stringify({ ...receipt, destination }), contentType: 'application/json' });
});

test('one-time Files link downloads anonymously once and can be revoked', async ({ page, browser }, info) => {
    const origin = new URL(info.project.use.baseURL!).origin;
    expect(new URL(origin).hostname).toBe('127.0.0.1');
    const login = await page.request.post('/api/basic-auth/sign-in', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' },
        data: { email: 'workspace-e2e@example.test', password: 'DisposableWorkspaceE2e!123' },
    });
    expect(login.ok()).toBe(true);
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome' }), button => button.click());
    await page.goto('/chat');
    await page.getByRole('complementary', { name: 'Navigation' }).getByRole('button', { name: 'Files', exact: true }).click({ timeout: 45_000 });
    const files = page.getByRole('region', { name: 'Workspace Files' });
    const bytes = Buffer.from('A single disposable original.');
    const name = 'handout.txt';
    await uploadWorkspaceFiles(files, { name, mimeType: 'text/plain', buffer: bytes });
    const menu = files.getByRole('button', { name: 'More actions for ' + name });
    const share = page.getByRole('menuitem', { name: 'Share…' });
    await expect(async () => {
        if (!await share.isVisible()) {
            await page.keyboard.press('Escape');
            await menu.click({ timeout: 1500 });
        }
        await expect(share).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 35000 });
    const dialog = page.getByRole('dialog', { name: 'Share file' });
    const create = async () => {
        await share.click();
        await dialog.getByRole('button', { name: 'Create link' }).click({ timeout: 8000 });
        return dialog.getByLabel('Download link').inputValue({ timeout: 10000 });
    };
    const first = await create();
    const guest = await browser.newPage();
    try {
        await guest.goto(first);
        await guest.reload();
        const download = guest.waitForEvent('download', { timeout: 8000 });
        await guest.getByRole('button', { name: 'Download file' }).click();
        const saved = await download;
        expect(saved.suggestedFilename()).toBe(name);
        expect(await readFile(await saved.path())).toEqual(bytes);
        const attempt = (url: string) => guest.request.post(origin + '/api/shared-file', { data: { token: new URL(url).hash.slice(1) } });
        expect((await attempt(first)).status()).toBe(404);
        await page.keyboard.press('Escape');
        await menu.click();
        const second = await create();
        await dialog.getByRole('button', { name: 'Revoke link' }).click();
        await expect(dialog.getByRole('button', { name: 'Create link' })).toBeVisible();
        expect((await attempt(second)).status()).toBe(404);
    } finally { await guest.close(); }
});
