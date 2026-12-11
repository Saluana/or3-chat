import { createHash, randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import Database from 'better-sqlite3';
import { registerAccount } from './fixtures/workspace-chat-home-account';

const artworkBase64 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const artwork = Buffer.from(artworkBase64, 'base64');

async function openFreshWorkspace(page: Page, info: TestInfo) {
    const origin = new URL(info.project.use.baseURL!).origin;
    const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
    await registerAccount(page.request, origin);
    const session = await page.request.get('/api/auth/session');
    expect(session.ok(), await session.text()).toBe(true);
    const { session: { workspace: { id: workspaceId } } } = await session.json();
    return { workspaceId: workspaceId as string, headers };
}

function backdropDraft(workspaceId: string) {
    const id = randomUUID();
    return {
        mediaPath: `/api/workspaces/home-media/${id}`,
        draft: {
            workspaceId,
            revision: 0,
            layout: { version: 1, rows: [], backdrop: { light: { assetId: id } } },
            uploads: [{ id, data: `data:image/gif;base64,${artworkBase64}` }],
        },
    };
}

test.describe('Workspace chat home server', () => {
    test.skip(process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true', 'Use the disposable workspace cloud runner with --chat-home.');
    test.describe.configure({ timeout: 120_000 });

    test('publishes the same artwork after a lost response and revision conflict', async ({ page }, info) => {
        const { workspaceId, headers } = await openFreshWorkspace(page, info);
        const { draft, mediaPath } = backdropDraft(workspaceId);
        await page.goto('/api/workspaces/home');
        await page.route('**/api/workspaces/home', async route => {
            const committed = await route.fetch();
            await route.abort();
            expect(committed.status(), await committed.text()).toBe(200);
        }, { times: 1 });
        await expect(page.evaluate(({ headers, draft }) => fetch('/api/workspaces/home', {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify(draft),
        }), { headers, draft })).rejects.toThrow('Failed to fetch');

        const publish = (data: typeof draft) => page.request.post('/api/workspaces/home', { headers, data });
        expect((await publish(draft)).status()).toBe(409);
        const saved = await page.request.get('/api/workspaces/home');
        const { revision } = await saved.json();
        expect(revision).toBe(1);
        const rebased = { ...draft, revision };
        const invalid = { id: draft.uploads[0]!.id, data: 'data:image/gif;base64,aW52YWxpZA==' };
        expect((await publish({ ...rebased, uploads: [invalid] })).status()).toBe(400);
        expect((await publish({ ...rebased, uploads: [...draft.uploads, ...draft.uploads] })).status()).toBe(400);

        const retried = await publish(rebased);
        expect(retried.status(), await retried.text()).toBe(200);
        expect(await retried.json()).toMatchObject({ revision: 2, layout: draft.layout });
        const image = await page.request.get(mediaPath);
        expect(image.status()).toBe(200);
        expect(await image.body()).toEqual(artwork);
    });

    test('caches private artwork without consuming the file download budget', async ({ page, browser }, info) => {
        const { workspaceId, headers } = await openFreshWorkspace(page, info);
        const { draft, mediaPath } = backdropDraft(workspaceId);
        const published = await page.request.post('/api/workspaces/home', { headers, data: draft });
        expect(published.status(), await published.text()).toBe(200);

        const other = await browser.newPage();
        try {
            expect((await other.request.get(mediaPath)).status()).toBe(401);
            await openFreshWorkspace(other, info);
            expect((await other.request.get(mediaPath)).status()).toBe(404);
        } finally {
            await other.close();
        }

        const image = await page.request.get(mediaPath);
        expect(image.status()).toBe(200);
        expect(await image.body()).toEqual(artwork);
        expect.soft(image.headers()['cache-control']).toMatch(/^private, max-age=[1-9]\d*, immutable$/);
        for (let request = 1; request < 100; request++) {
            const response = await page.request.get(mediaPath);
            expect(response.status(), `Artwork request ${request + 1}`).toBe(200);
            await response.dispose();
        }

        const missingHash = createHash('sha256').update(randomUUID()).digest('hex');
        const download = await page.request.post('/api/storage/presign-download', {
            headers, data: { workspace_id: workspaceId, hash: `sha256:${missingHash}` },
        });
        expect(download.status(), await download.text()).toBe(404);
    });

    test('a workspace that moved storage can still remove artwork from the old provider', async ({ page }, info) => {
        const { workspaceId, headers } = await openFreshWorkspace(page, info);
        const { draft, mediaPath } = backdropDraft(workspaceId);
        const published = await page.request.post('/api/workspaces/home', { headers, data: draft });
        expect(published.status(), await published.text()).toBe(200);

        const directory = process.env.OR3_WORKSPACE_CLOUD_E2E_DIR!;
        expect(basename(directory)).toMatch(/^or3-workspace-cloud-e2e-/);
        const db = new Database(join(directory, 'sync.sqlite'), { fileMustExist: true });
        try {
            const moved = db.prepare(`
                UPDATE admin_workspace_settings SET value = json_set(value, ?, 's3')
                WHERE workspace_id = ? AND key = 'chat.home'
            `).run(`$.assets."${draft.uploads[0]!.id}".provider`, workspaceId);
            expect(moved.changes).toBe(1);
        } finally {
            db.close();
        }
        expect((await page.request.get(mediaPath)).status()).toBe(404);
        const reset = await page.request.post('/api/workspaces/home', { headers, data: { workspaceId, revision: 1, layout: null } });
        expect(reset.status(), await reset.text()).toBe(200);
        expect(await reset.json()).toMatchObject({ revision: 2, layout: null });
    });
});
