import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { registerAccount } from './fixtures/workspace-chat-home-account';

const configureButton = 'Customize start screen';

async function openFreshWorkspace(page: Page, info: TestInfo) {
    const origin = new URL(info.project.use.baseURL!).origin;
    await registerAccount(page.request, origin);
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('textbox', { name: 'Message input', exact: true })).toBeVisible({ timeout: 60_000 });
}

async function seedDraft(page: Page, layout: unknown) {
    const { session: { user, workspace }, workspaceHome } = await (await page.request.get('/api/auth/session')).json();
    await page.evaluate(({ key, revision, layout }) => new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('or3-workspace-home-drafts', 10);
        request.onupgradeneeded = () => { request.result.createObjectStore('drafts'); };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const database = request.result;
            const transaction = database.transaction('drafts', 'readwrite');
            transaction.oncomplete = () => { database.close(); resolve(); };
            transaction.onabort = () => { database.close(); reject(transaction.error); };
            transaction.objectStore('drafts').put({ revision, layout, images: {} }, key);
        };
    }), { key: JSON.stringify([user.id, workspace.id]), revision: workspaceHome.revision, layout });
}

test.describe('Workspace chat home drafts', () => {
    test.skip(process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true', 'Use the disposable workspace cloud runner with --chat-home.');
    test.describe.configure({ timeout: 120_000 });
    test.use({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });

    test('publishes a heading that starts with Data:', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        await editor.getByRole('button', { name: 'More layout options', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Clear layout', exact: true }).click();
        await editor.getByRole('button', { name: 'Add row', exact: true }).click();
        await editor.getByRole('button', { name: '1 column', exact: true }).click();
        await editor.getByRole('button', { name: 'Add widget to row 1, column group 1' }).click();
        await page.getByRole('dialog', { name: 'Add widget', exact: true }).getByRole('option', { name: /^Heading/ }).click();
        const heading = editor.getByRole('textbox', { name: 'Heading', exact: true });
        await heading.fill('Data: Q3 numbers');
        await heading.press('Enter');
        await editor.getByRole('button', { name: 'Publish', exact: true }).click();
        await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish to workspace' }).click();
        await expect(page.getByText('Your start screen is live. Members see it on their next new chat.', { exact: true })).toBeVisible();
        await page.goto('/chat');
        const home = page.getByRole('region', { name: 'Workspace start screen' });
        await expect(home.getByRole('heading', { name: 'Data: Q3 numbers', exact: true })).toBeVisible();
    });

    test('rejects inline copy over the layout budget and preserves the draft', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        const lastValid = 'Quarterly numbers';
        await seedDraft(page, {
            version: 1,
            rows: [
                { id: 'heading-row', columns: 1, cells: [{ id: 'heading-cell', span: 1, blocks: [
                    { id: 'heading', kind: 'heading', text: 'Previous draft heading' },
                ] }] },
                { id: 'copy-row', columns: 1, cells: [{ id: 'copy-cell', span: 1, blocks: Array.from({ length: 11 }, (_, i) => ({
                    id: `copy-${i}`, kind: 'text', text: '界'.repeat(1900),
                })) }] },
            ],
        });
        const customize = page.getByRole('button', { name: configureButton, exact: true });
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        const selectHeading = () => editor.getByRole('button', { name: /^(Previous draft heading|Quarterly numbers)$/ }).click();
        await customize.click();
        await selectHeading();
        const heading = editor.getByRole('textbox', { name: 'Heading', exact: true });
        await heading.fill(lastValid);
        await heading.press('Enter');
        await heading.fill('界'.repeat(1000));
        await heading.press('Enter');
        await expect(editor.getByRole('alert')).toHaveText('That value can’t be used here.');
        await expect(heading).toHaveText(lastValid);
        await editor.getByRole('button', { name: 'Close editor', exact: true }).click();
        await customize.click();
        await selectHeading();
        await expect(heading).toHaveText(lastValid);
    });

    test('warns the owner when a stored draft cannot be loaded', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await seedDraft(page, { version: 1, rows: [{ id: 'invalid', columns: 0, cells: [] }] });
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        await expect(editor.getByText('This draft could not be loaded.', { exact: true })).toBeVisible();
    });
});
