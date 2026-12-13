import { expect, test, type Page } from '@playwright/test';

test.skip(process.env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS !== 'true', 'Requires the production journey harness');
test.setTimeout(120_000);
test.use({ viewport: { width: 1440, height: 1000 } });

const chat = '/__or3-chat-journey-test';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const textbox = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true });
const composer = (page: Page) => textbox(page, 'Message input');
const editor = (page: Page) => page.locator('.cm-editor-user [contenteditable=true]');
const userMessage = (page: Page, text: string) => page.locator('.cm-text-user').getByText(text, { exact: true });

test.beforeEach(async ({ context }) => {
    await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.hostname !== '127.0.0.1') return route.abort('blockedbyclient');
        if (url.pathname === '/api/__or3-e2e/models') {
            return route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } });
        }
        return route.continue();
    });
});

let devGraphWarmed = false;

async function openChat(page: Page, query = '') {
    await page.goto(chat + query);
    await expect(page.getByTestId('production-chat-journey')).toBeVisible({ timeout: 60_000 });
    await expect(composer(page)).toBeVisible({ timeout: 60_000 });
    if (!devGraphWarmed) {
        // Warm Nuxt's lazily compiled chat graph once before exercising persisted state.
        devGraphWarmed = true;
        await page.reload();
        await expect(page.getByTestId('production-chat-journey')).toBeVisible({ timeout: 60_000 });
        await expect(composer(page)).toBeVisible({ timeout: 60_000 });
    }
}

async function send(page: Page, prompt: string) {
    await composer(page).fill(prompt);
    await button(page, 'Send message').click();
}

async function completedChat(page: Page) {
    await openChat(page);
    await send(page, 'journey:complete');
    await expect(page.getByText('Hello from deterministic stream.')).toBeVisible();
    await expect(button(page, 'Send message')).toBeVisible();
}

async function edit(page: Page) {
    const row = page.locator('[data-msg-id]').filter({ has: userMessage(page, 'journey:complete') });
    await row.getByRole('button', { name: 'Edit message' }).click();
    await expect(editor(page)).toBeVisible();
}

test('refresh on the first visible delta offers continuation', async ({ page }) => {
    await openChat(page);
    await send(page, 'journey:refresh');
    // Reload on first paint, without waiting for a durable row or the second chunk.
    const partial = page.getByText('Partial response before refresh.');
    await partial.waitFor({ state: 'visible' });
    await page.reload();
    await expect(userMessage(page, 'journey:refresh')).toBeVisible({ timeout: 30_000 });
    await expect(partial).toBeVisible();
    const resume = button(page, 'Continue generation').last();
    await expect(resume).toBeVisible({ timeout: 35_000 });
    await expect(resume).toBeEnabled();
    await expect(button(page, 'Stop generation')).toHaveCount(0);
    await expect(button(page, 'Send message')).toBeVisible();
});

test('offline interruption retains the turn and retry completes once online', async ({ page, context }) => {
    await openChat(page);
    // Offline mode alone cannot disconnect the harness's in-memory SSE stream.
    // Forward exactly one chunk and drop that response on Chromium's offline event.
    await page.evaluate(() => {
        const fetch = window.fetch;
        window.fetch = async (input, init) => {
            const response = await fetch(input, init);
            const url = input instanceof Request ? input.url : String(input);
            if (!url.includes('/api/__or3-e2e/chat/completions') || !response.body) return response;
            window.fetch = fetch;
            const reader = response.body.getReader();
            const first = await reader.read();
            if (first.done) throw new Error('Missing initial SSE delta');
            const body = new ReadableStream({
                start(controller) {
                    controller.enqueue(first.value);
                    window.addEventListener('offline', () => {
                        controller.error(new TypeError('Failed to fetch'));
                        void reader.cancel();
                    }, { once: true });
                },
            });
            return new Response(body, { headers: response.headers });
        };
    });
    await send(page, 'journey:error');
    const partial = page.getByText('Partial response before failure.');
    await expect(partial).toBeVisible();
    await expect(button(page, 'Stop generation')).toBeVisible();
    await context.setOffline(true);
    const failure = page.getByRole('alert', { name: 'Response failed' });
    await expect(failure).toBeVisible();
    await expect(failure).toContainText(/offline|connection|network|retry|try again|interrupted/i);
    await expect(button(page, 'Stop generation')).toHaveCount(0);
    await expect(userMessage(page, 'journey:error')).toBeVisible();
    await expect(partial).toBeVisible();
    await context.setOffline(false);
    await button(page, 'Retry message').click();
    await expect(page.getByText('Recovered after retry.')).toBeVisible();
    await expect(failure).toHaveCount(0);
    await expect(userMessage(page, 'journey:error')).toHaveCount(1);
    await expect(button(page, 'Send message')).toBeVisible();
});

test('reopening Edit after reload restores an unsaved message', async ({ page }) => {
    await completedChat(page);
    await edit(page);
    await editor(page).fill('Unsubmitted revision');
    await page.reload();
    await edit(page);
    await expect(editor(page)).toHaveText('Unsubmitted revision');
});

test('a stale tab must review the newer message before replacing it', async ({ page, context }) => {
    await completedChat(page);
    const other = await context.newPage();
    await openChat(other);
    await edit(page);
    await edit(other);
    await editor(other).fill('Second tab revision');
    await editor(page).fill('First tab revision');
    await button(page, 'Save').click();
    await expect(userMessage(page, 'First tab revision')).toBeVisible();
    await button(other, 'Save').click();
    const conflict = other.getByRole('alert').filter({ hasText: 'This message changed elsewhere' });
    await expect(conflict).toContainText('First tab revision');
    await expect(editor(other)).toHaveText('Second tab revision');
    await page.reload();
    await expect(userMessage(page, 'First tab revision')).toBeVisible({ timeout: 30_000 });
    await button(other, 'Save my version').click();
    await expect(userMessage(other, 'Second tab revision')).toBeVisible();
    await page.reload();
    await expect(userMessage(page, 'Second tab revision')).toBeVisible({ timeout: 30_000 });
});

const sidebar = (page: Page, title: string) => page.getByRole('complementary', { name: 'Navigation' })
    .getByRole('button', { name: 'Open ' + title, exact: true });

test('thread draft survives sidebar, new chat, split, document and reload', async ({ page }) => {
    await openChat(page, '?project=1');
    await button(page, 'New chat').first().click();
    await send(page, 'journey:complete');
    const second = sidebar(page, 'Scripted conversation');
    await expect(second).toBeVisible({ timeout: 15_000 });
    const first = sidebar(page, 'Saffron project chat');
    await first.click();
    const draft = 'Keep this with the saffron chat';
    await composer(page).fill(draft);
    await second.click();
    await expect(userMessage(page, 'journey:complete')).toBeVisible();
    await expect(composer(page)).toHaveText('');
    await first.click();
    await expect(composer(page)).toHaveText(draft);
    await button(page, 'New chat').first().click();
    await expect(composer(page)).toHaveText('');
    await first.click();
    await expect(composer(page)).toHaveText(draft);
    await button(page, 'New split').click();
    await expect(composer(page)).toHaveCount(2);
    await expect(composer(page).first()).toHaveText(draft);
    await button(page, 'Close split').last().click();
    await expect(composer(page)).toHaveText(draft);
    await sidebar(page, 'Workspace evidence').click();
    await expect(textbox(page, 'Document body')).toBeVisible({ timeout: 30_000 });
    await first.click();
    await expect(composer(page)).toHaveText(draft);
    await page.reload();
    await expect(composer(page)).toHaveText(draft, { timeout: 30_000 });
});

async function openDocument(page: Page) {
    await openChat(page, '?project=1');
    await page.goto('/chat');
    await sidebar(page, 'Workspace evidence').click();
    await expect(textbox(page, 'Document body')).toContainText('saffron decision', { timeout: 30_000 });
    await expect(page).toHaveURL(/\/docs\/.+/);
}

test('document AI instruction survives switching to chat and refreshing the document', async ({ page }) => {
    await openDocument(page);
    const prompt = textbox(page, 'Document AI prompt');
    const instruction = 'Summarize the original decision';
    await prompt.fill(instruction);
    await sidebar(page, 'Saffron project chat').click();
    await expect(composer(page)).toBeVisible();
    await expect(page).toHaveURL(/\/chat\/saffron-project-chat/);
    await sidebar(page, 'Workspace evidence').click();
    await expect(prompt).toHaveText(instruction);
    await expect(page).toHaveURL(/\/docs\/.+/);
    await page.reload();
    await expect(prompt).toHaveText(instruction, { timeout: 30_000 });
});

async function failPostWrites(page: Page) {
    return page.evaluateHandle(() => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
            if (this.name === 'current_posts') throw new DOMException('Synthetic full storage', 'QuotaExceededError');
            return put.apply(this, args);
        };
        return () => { IDBObjectStore.prototype.put = put; };
    });
}

test('failed prompt save on Back retains the editor until Retry succeeds', async ({ page }) => {
    await openChat(page, '?workspace=1');
    for (const name of ['Settings', 'System prompt for this chat', 'Open full library', 'Create prompt']) {
        await button(page, name).click();
    }
    const instructions = textbox(page, 'System prompt instructions');
    await expect(instructions).toBeVisible();
    const restore = await failPostWrites(page);
    await instructions.fill('Always include units');
    await button(page, 'Back to list').click();
    await expect(page.getByText(/Changes could not be saved/)).toBeVisible();
    await expect(instructions).toHaveText('Always include units');
    await expect(button(page, 'Discard')).toBeEnabled();
    await restore.evaluate(fn => fn());
    await button(page, 'Retry').click();
    await expect(page.getByText(/Changes could not be saved/)).toHaveCount(0);
    await button(page, 'Back to list').click();
    await expect(page.getByRole('article')).toContainText('Always include units');
});

test('failed document save keeps the document open on navigation to /docs', async ({ page }) => {
    await openDocument(page);
    const body = textbox(page, 'Document body');
    const draft = 'Uncommitted document revision';
    const retry = button(page, 'Retry document save');
    const restore = await failPostWrites(page);
    await body.fill(draft);
    await expect(retry).toBeVisible();
    // Exercise the same-page route watcher without tearing down the editor.
    await page.evaluate(() => {
        const app = document.querySelector('#__nuxt') as HTMLElement & {
            __vue_app__: { config: { globalProperties: { $router: { push(path: string): Promise<void> } } } };
        };
        return app.__vue_app__.config.globalProperties.$router.push('/docs');
    });
    await expect(page.getByText('Document still open', { exact: true })).toBeVisible();
    await expect(body).toHaveText(draft);
    await expect(retry).toBeVisible();

    await restore.evaluate(fn => fn());
    await retry.click();
    await expect(retry).toBeHidden();
    await expect(body).toHaveText(draft);
});

test('a failed document save restores the local draft and recovery banner after reload', async ({ page }) => {
    await page.goto('/__or3-document-journey-test');
    const body = textbox(page, 'Document body');
    const saved = page.getByTestId('persisted-document-body');
    const retry = button(page, 'Retry document save');
    const draft = 'Retained through a quota failure';
    await expect(body).toContainText('Initial document text.', { timeout: 45_000 });
    await failPostWrites(page);
    await body.fill(draft);
    await expect(retry).toBeVisible();
    await page.reload();
    await expect(body).toHaveText(draft, { timeout: 30_000 });
    await expect(saved).toHaveText('Initial document text.');
    await expect(page.getByText('Your changes have not been saved locally.')).toBeVisible();
    await retry.click();
    await expect(saved).toHaveText(draft);
    await expect(retry).toBeHidden();
});

test('website draft links preserve other drafts and are consumed only once', async ({ page }) => {
    const first = 'A café for birds 🐦 #1 & <b>ideas</b>';
    const second = 'What should I draw?';
    const field = page.locator('#chat-input-main [contenteditable=true]:visible');
    const tabs = page.getByRole('tab');
    const openDraft = async (text: string) => {
        await page.goto('/chat#or3-draft-' + Buffer.from(text).toString('base64url'));
        await expect(field).toHaveText(text, { timeout: 60_000 });
        await expect(page).toHaveURL(/\/chat$/);
        await expect(page.locator('[data-msg-id]')).toHaveCount(0);
    };

    await openDraft(first);
    const dismiss = page.locator('.welcome-card-dismiss');
    if (await dismiss.isVisible()) await dismiss.click();
    const tabCount = await tabs.count();
    await page.reload();
    await expect(field).toHaveText(first, { timeout: 30_000 });
    await expect(tabs).toHaveCount(tabCount);
    // Leave the app as a visitor would before returning from the website.
    await page.goto('about:blank');
    await openDraft(second);
    await expect(tabs).toHaveCount(tabCount + 1);
    await tabs.nth(tabCount - 1).click({ timeout: 5_000 });
    await expect(field).toHaveText(first);
});
