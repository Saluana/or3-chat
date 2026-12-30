import { openComposerWarnings } from './fixtures/composer-warnings';
import { uploadWorkspaceFiles } from './fixtures/workspace-upload';
import { expect, test, type Page } from '@playwright/test';
import { chatPage, openPlainChat, routeModels } from './fixtures/production-chat-models';
import { readFile, writeFile } from 'node:fs/promises';
import { completeWelcomeOnboarding } from '../../scripts/release/browser-onboarding.mjs';

test.skip(
    process.env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS !== 'true',
    'Production journeys require OR3_PRODUCTION_JOURNEY_TEST_HARNESS=true'
);

test('the decision model chooses a saved, default, or disabled system prompt for the first message', async ({ page }, info) => {
    test.setTimeout(120_000);
    page.setDefaultTimeout(12_000);
    const decisions: { request: string; criteria: Record<string, string>; choice: string }[] = [];
    await page.route('**/api/{alpha,v1}/decisions', async route => {
        const { model, state, questions } = route.request().postDataJSON() as {
            model: string; state: { request: string }; questions: { system_prompt?: { criteria: Record<string, string> } };
        };
        if (!questions.system_prompt) return route.fulfill({ status: 503 });
        const { criteria } = questions.system_prompt;
        const request = state.request;
        const choice = request.includes('bypass the template') ? 'promptless'
            : request.includes('unknown choice') ? 'unlisted_prompt'
            : request.includes('outage') ? Object.keys(criteria).find(key => criteria[key]!.includes('Ops playbook'))!
            : 'default';
        decisions.push({ request, criteria, choice });
        await route.fulfill({ json: { model, usage: { input_tokens: 12, output_tokens: 1 },
            answers: { system_prompt: { type: 'choice', choice, probabilities: { [choice]: 1 } } } } });
    });
    await page.goto(`${chatPage}?workspace=1&turns=1`);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 60_000 });
    await page.evaluate(async () => {
        const postsStore = 'current_posts';
        const fixtureDocument = localStorage.getItem('or3:e2e:workspace-document');
        if (!fixtureDocument) throw new Error('The workspace fixture document is missing.');
        for (const { name } of await indexedDB.databases()) {
            if (!name?.startsWith('or3-db')) continue;
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open(name);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            try {
                if (!db.objectStoreNames.contains(postsStore)) continue;
                const hasFixture = await new Promise<boolean>((resolve, reject) => {
                    const request = db.transaction(postsStore).objectStore(postsStore).getKey(fixtureDocument);
                    request.onsuccess = () => resolve(request.result !== undefined);
                    request.onerror = () => reject(request.error);
                });
                if (!hasFixture) continue;
                await new Promise<void>((resolve, reject) => {
                    const tx = db.transaction([postsStore, 'current_kv'], 'readwrite');
                    tx.oncomplete = () => resolve();
                    tx.onabort = () => reject(tx.error);
                    const timestamp = Math.floor(Date.now() / 1000);
                    for (const [id, title, tag, text] of [
                        ['incident-prompt', 'Ops playbook', 'incident response', 'Use the incident checklist.'],
                        ['frontend-prompt', 'Frontend review', 'css refactor', 'Check the cascade.'],
                    ]) {
                        tx.objectStore(postsStore).put({ id, title, postType: 'prompt', created_at: timestamp, updated_at: timestamp,
                            deleted: false, clock: 1, meta: JSON.stringify({ tags: [tag] }),
                            content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }) });
                    }
                    tx.objectStore('current_kv').put({ id: 'default-prompt-fixture', name: 'default_system_prompt_id',
                        value: 'frontend-prompt', created_at: timestamp, updated_at: timestamp, deleted: false, clock: 1 });
                });
                return;
            } finally {
                db.close();
            }
        }
        throw new Error('The fixture workspace database is missing.');
    });
    await page.reload();

    const openExperiment = async () => {
        await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
        const dashboard = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Close dashboard' }) });
        await dashboard.getByRole('button', { name: 'Settings', exact: true }).click();
        await dashboard.getByRole('button', { name: 'Experimental', exact: true }).click();
        return dashboard.getByRole('switch', { name: 'Automatic system prompts', exact: true });
    };
    const sendAndReadSystem = async (message: string) => {
        await send(page, message);
        const lastRequest = () => page.evaluate(() => {
            const requests = JSON.parse(localStorage.getItem('or3:e2e:turn-requests') ?? '[]') as { role: string; text: string }[][];
            return requests.at(-1) ?? [];
        });
        await expect.poll(async () => (await lastRequest()).findLast(({ role }) => role === 'user')?.text).toContain(message);
        await expect(page.getByRole('button', { name: 'Stop generation' })).toHaveCount(0);
        return (await lastRequest()).filter(({ role }) => role === 'system').map(({ text }) => text);
    };
    const setting = await openExperiment();
    await expect(setting).toBeEnabled();
    await expect(setting).toHaveAttribute('aria-checked', 'false');
    await page.getByRole('button', { name: 'Close dashboard' }).click();
    expect(await sendAndReadSystem('How do we bring the service back after the outage?')).toEqual(['Check the cascade.']);
    expect(decisions).toHaveLength(0);

    await (await openExperiment()).click();
    await expect(setting).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('button', { name: 'Close dashboard' }).click();
    expect(await sendAndReadSystem('Review this css refactor now.')).toEqual(['Check the cascade.']);
    expect(decisions).toHaveLength(0);

    await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
    expect(await sendAndReadSystem('Help us recover from a service outage.')).toEqual(['Use the incident checklist.']);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.criteria).toMatchObject({ default: expect.stringContaining('Frontend review'), promptless: expect.any(String) });
    expect(Object.values(decisions[0]!.criteria)).toEqual(expect.arrayContaining([
        expect.stringContaining('Use the incident checklist.'), expect.stringContaining('css refactor'),
    ]));
    await page.reload();
    const followUp = await sendAndReadSystem('Now review this css refactor.');
    expect(followUp).toContain('Use the incident checklist.');
    expect(followUp).not.toContain('Check the cascade.');
    expect(decisions).toHaveLength(1);

    await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'System prompt for this chat', exact: true }).click();
    await page.getByRole('button', { name: /Disabled Send no system prompt/ }).click();
    await page.getByRole('button', { name: 'Switch to no system prompt', exact: true }).click();
    await expect(page.getByRole('button', { name: 'System prompt for this chat', exact: true })).toContainText('Disabled');
    await page.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    expect(await sendAndReadSystem('Draft an outage response for Friday.')).toEqual([]);
    expect(decisions).toHaveLength(1);

    await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
    expect(await sendAndReadSystem('Use the normal instructions here.')).toEqual(['Check the cascade.']);
    await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
    expect(await sendAndReadSystem('For this chat, bypass the template.')).toEqual([]);
    await page.reload();
    expect(await sendAndReadSystem('Can we discuss the outage now?')).toEqual([]);
    await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
    expect(await sendAndReadSystem('Simulate an unknown choice.')).toEqual(['Check the cascade.']);
    expect(decisions.map(({ choice }) => choice)).toEqual([expect.stringMatching(/^prompt_\d+$/), 'default', 'promptless', 'unlisted_prompt']);

    await page.getByRole('button', { name: 'Open project Workspace fixture project', exact: true }).click();
    await page.getByRole('button', { name: 'New in Workspace fixture project', exact: true }).click();
    await page.getByRole('menuitem', { name: 'New chat', exact: true }).click();
    // Project chat creation persists asynchronously. Wait for the new pane
    // before typing so the previous conversation cannot receive this turn.
    await expect(page.getByRole('tab', { name: 'New chat', exact: true, selected: true })).toBeVisible();
    expect(await sendAndReadSystem('Help this project recover from an outage.')).toContain('Use the incident checklist.');
    expect(decisions).toHaveLength(5);

    await info.attach('first-message-system-prompts', {
        body: JSON.stringify({ decisions, requests: await page.evaluate(() => JSON.parse(localStorage.getItem('or3:e2e:turn-requests') ?? '[]')) }),
        contentType: 'application/json',
    });
});

test('disconnected welcome keeps editor history and loads settings on first opening', async ({ page }, info) => {
    let catalogRequests = 0;
    await routeModels(page, [{ id: 'openai/gpt-4o-mini', name: 'GPT-4o mini', context_length: 128000,
        top_provider: { max_completion_tokens: 8192 }, supported_parameters: ['tools'], pricing: { prompt: '0', completion: '0' } }],
        () => { catalogRequests++; });
    await page.goto('/chat');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 30_000 });
    await input.fill('Immediate typing stays smooth');
    await input.press('ControlOrMeta+z');
    await expect(input).toBeEmpty();
    await input.press('ControlOrMeta+Shift+z');
    await expect(input).toHaveText('Immediate typing stays smooth');
    await completeWelcomeOnboarding(page);
    expect(catalogRequests).toBe(0);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Close chat settings', exact: true })).toBeVisible();
    await expect.poll(() => catalogRequests).toBeGreaterThan(0);
    await page.screenshot({ path: info.outputPath('first-settings-and-editor.png'), animations: 'disabled' });
    await info.attach('first-settings-and-editor', {
        path: info.outputPath('first-settings-and-editor.png'), contentType: 'image/png',
    });
    await page.getByRole('button', { name: 'Model catalog Browse and compare available models.', exact: true }).click();
    const catalog = page.getByRole('dialog', { name: 'Model catalog', exact: true });
    await expect(catalog.getByRole('listitem').filter({ hasText: 'GPT-4o mini' })).toBeVisible();
});

test('tool round limit accepts only whole numbers in range or a blank default', async ({ page }, info) => {
    await page.goto(`${chatPage}?workspace=1`);
    const openLimit = async () => {
        await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
        const dashboard = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Close dashboard' }) });
        await dashboard.getByRole('button', { name: 'Settings', exact: true }).click();
        await dashboard.getByRole('button', { name: /^AI Settings/ }).click();
        await dashboard.getByRole('button', { name: /Tool round limit/ }).click();
    };
    await openLimit();
    const limit = page.getByLabel('Tool round limit per reply', { exact: true });
    const save = page.getByRole('button', { name: 'Save limit' });
    await limit.fill('12');
    await limit.pressSequentially('e+-.abc');
    await expect(limit).toHaveValue('12');
    await limit.press('ControlOrMeta+a');
    await page.keyboard.insertText('1.5');
    await expect(limit).toHaveValue('12');
    for (const value of ['0', '101']) {
        await limit.fill(value);
        await expect(limit).toHaveAttribute('aria-invalid', 'true');
        await expect(save).toBeDisabled();
    }
    for (const value of ['1', '100', '']) {
        await limit.fill(value);
        await save.click();
        await expect(page.getByText('Saved', { exact: true })).toBeVisible();
        await page.reload();
        await openLimit();
        await expect(limit).toHaveValue(value);
    }
    await info.attach('verified-round-limit', { body: await limit.inputValue() || 'Workspace default', contentType: 'text/plain' });
});

test('release onboarding waits for a late welcome before using the account menu', async ({ page }) => {
    await page.setContent(`<button aria-label="Account menu" onclick="this.textContent='Opened'">Account</button>`);
    await page.evaluate(() => {
        setTimeout(() => {
            const backdrop = document.createElement('div');
            backdrop.setAttribute('data-welcome-backdrop', '');
            backdrop.style.cssText = 'position:fixed;inset:0;background:white';
            backdrop.innerHTML = `<div data-welcome-card><p>Connect OpenRouter to start chatting.</p>
                <button>Connect with OpenRouter</button><button aria-label="Dismiss welcome">Close</button></div>`;
            backdrop.querySelector('[aria-label="Dismiss welcome"]')!.addEventListener('click', () => {
                document.body.dataset.welcomeDismissed = 'true';
                backdrop.remove();
            });
            document.body.append(backdrop);
        }, 250);
    });
    await completeWelcomeOnboarding(page);
    await expect(page.locator('body')).toHaveAttribute('data-welcome-dismissed', 'true');
    await page.getByRole('button', { name: 'Account menu' }).click();
    await expect(page.getByRole('button', { name: 'Account menu' })).toHaveText('Opened');
    await expect(page.locator('[data-welcome-backdrop]')).toHaveCount(0);
});

test('release onboarding fails when the expected welcome never appears or cannot dismiss', async ({ page }) => {
    await page.setContent('<p>No welcome</p>');
    await expect(completeWelcomeOnboarding(page, 300)).rejects.toThrow();
    await page.setContent(`<div data-welcome-backdrop><div data-welcome-card>
        <p>Connect OpenRouter to start chatting.</p><button>Connect with OpenRouter</button>
        <button aria-label="Dismiss welcome">Close</button></div></div>`);
    await expect(completeWelcomeOnboarding(page, 300)).rejects.toThrow();
    await expect(page.locator('[data-welcome-backdrop]')).toBeVisible();
});
const fixturePng = { name: 'composer.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=', 'base64') };

const draftRecoveryScripts = new WeakMap<Page, string[]>();

async function retryDraftRestore(page: Page, text: string): Promise<void> {
    const retry = page.getByRole('button', { name: 'Retry restore', exact: true });
    await expect(retry.first()).toBeVisible();
    // A native account-index failure can warn multiple retained tab owners.
    // Retry those real notices; the active saved buffer must be restored below.
    while (await retry.count()) {
        const before = await retry.count();
        try {
            await retry.first().click({ timeout: 5_000 });
        } catch (error) {
            // Repair can finish a pending startup restore while the notice closes.
            if (await page.getByRole('textbox', { name: 'Message input' }).innerText() !== text) throw error;
        }
        await expect.poll(() => retry.count()).toBeLessThan(before);
    }
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveText(text);
    await expect(page.getByText('Draft could not be restored', { exact: true })).toHaveCount(0);
}

// Chats open at their bottom and mount only rows near the viewport. Scroll to
// the first message, a compacted chat's summary card, as a reader would.
// Navigation can still move the list to its own target, so callers retry.
// Open chat tabs stay mounted while hidden; only the visible list is the reader's chat.
function visibleMessageList(page: Page) {
    return page.locator('.chat-message-list:visible').filter({ has: page.locator('[data-msg-id]') }).first();
}

async function revealFirstMessage(page: Page): Promise<boolean> {
    const list = visibleMessageList(page);
    try {
        // A wheel gesture is reader intent; a programmatic scroll can land inside the
        // list's own anchor jump and be re-pinned to that target.
        await list.hover({ timeout: 1_000 });
        await page.mouse.wheel(0, -1_000_000);
        await list.locator('.or3-scroll-item[data-index="0"]').waitFor({ state: 'attached', timeout: 1_000 });
        return true;
    } catch {
        return false;
    }
}

async function compactionSummaryId(page: Page): Promise<string | null> {
    if (!await revealFirstMessage(page)) return null;
    const row = visibleMessageList(page).locator('.or3-scroll-item[data-index="0"] [data-msg-id]')
        .filter({ has: page.locator('[data-compaction-card]') });
    return await row.count() ? row.getAttribute('data-msg-id') : null;
}

// Each attempt scrolls and waits for the first row, so allow navigation on a
// loaded dev server more time than the default poll budget.
const COMPACTION_NAVIGATION_TIMEOUT = 15_000;

async function settledCompactionSummaryId(page: Page, timeout = COMPACTION_NAVIGATION_TIMEOUT): Promise<string> {
    let id: string | null = null;
    await expect.poll(async () => (id = await compactionSummaryId(page)), { timeout }).not.toBeNull();
    return id!;
}

test.describe('chat draft storage recovery faults', () => {
    test.describe.configure({ timeout: 120_000 });
    test.beforeEach(async ({ context, page }) => {
        const scripts: string[] = []; draftRecoveryScripts.set(page, scripts);
        page.on('request', request => { if (request.resourceType() === 'script') scripts.push(request.url()); });
        if (process.env.OR3_RECOVERY_NATIVE_TRACE === 'true') await page.addInitScript(() => {
            const set = Storage.prototype.setItem; const get = Storage.prototype.getItem;
            const put = IDBObjectStore.prototype.put; const remove = IDBObjectStore.prototype.delete;
            const record = (op: string, value: unknown) => {
                try {
                    const key = 'or3:e2e:native-draft-trace'; const rows = JSON.parse(localStorage.getItem(key) ?? '[]');
                    rows.push({ op, value, page: performance.timeOrigin, at: Date.now(), editor: (document.querySelector('[aria-label="Message input"]') as HTMLElement | null)?.innerText });
                    set.call(localStorage, key, JSON.stringify(rows.slice(-100)));
                } catch { /* Observations cannot change native persistence behavior. */ }
            };
            Storage.prototype.setItem = function (key, value) {
                const result = set.call(this, key, value);
                if (key.startsWith('or3:tab-draft-journal:') || key.startsWith('or3:workspace-tabs:v1:')) record('storage-set', { key, value });
                return result;
            };
            Storage.prototype.getItem = function (key) {
                const result = get.call(this, key);
                if (key.startsWith('or3:workspace-tabs:v1:')) record('storage-get', { key, value: result });
                return result;
            };
            IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
                if (this.name === 'current_workspace_tab_drafts') record('put-attempt', args[0]); return put.apply(this, args);
            };
            IDBObjectStore.prototype.delete = function (...args: Parameters<typeof remove>) {
                if (this.name === 'current_workspace_tab_drafts') record('delete-attempt', args[0]); return remove.apply(this, args);
            };
        });
        await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1'
            ? route.continue() : route.abort('blockedbyclient'));
        await page.goto('/chat');
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 60_000 });
        await expect(page.getByRole('button', { name: 'Dismiss welcome', exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Dismiss welcome', exact: true }).click();
        await expect.poll(() => page.evaluate(() => Object.keys(localStorage)
            .filter(key => key.startsWith('or3:workspace-tabs:v1:')).length)).toBeGreaterThan(0);
    });

    test.afterEach(async ({ page }, info) => {
        if (process.env.OR3_RECOVERY_NATIVE_TRACE !== 'true' || page.isClosed()) return;
        const receipt = await page.evaluate(async () => {
            const rows: unknown[] = [];
            for (const { name } of await indexedDB.databases()) {
                if (!name?.startsWith('or3-db')) continue;
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
                });
                if (db.objectStoreNames.contains('current_workspace_tab_drafts')) rows.push(...await new Promise<unknown[]>((resolve, reject) => {
                    const request = db.transaction('current_workspace_tab_drafts', 'readonly').objectStore('current_workspace_tab_drafts').getAll();
                    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
                }));
                db.close();
            }
            return { rows, liveText: (document.querySelector('[aria-label="Message input"]') as HTMLElement | null)?.innerText,
                storage: Object.fromEntries(Object.entries(localStorage).filter(([key]) => key === 'or3:e2e:native-draft-trace' || key.startsWith('or3:workspace-tabs:v1:') || key.startsWith('or3:tab-draft-journal:'))) };
        });
        await writeFile(info.outputPath('native-draft-trace.json'), JSON.stringify(receipt, null, 2));
    });

    async function savedTexts(page: Page, store = 'current_workspace_tab_drafts'): Promise<string[]> {
        return page.evaluate(async store => {
            const texts: string[] = [];
            for (const { name } of await indexedDB.databases()) {
                if (!name?.startsWith('or3-db')) continue;
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const open = indexedDB.open(name);
                    open.onsuccess = () => resolve(open.result);
                    open.onerror = () => reject(open.error);
                });
                if (db.objectStoreNames.contains(store)) {
                    const rows = await new Promise<Array<{ draft: { text: string } | null }>>((resolve, reject) => {
                        const tx = db.transaction(store, 'readonly');
                        const read = tx.objectStore(store).getAll();
                        tx.oncomplete = () => resolve(read.result);
                        tx.onabort = () => reject(tx.error);
                    });
                    texts.push(...rows.flatMap(row => row.draft ? [row.draft.text] : []));
                }
                db.close();
            }
            return texts;
        }, store);
    }

    async function savedAttachmentReferences(page: Page): Promise<number> {
        return page.evaluate(async () => {
            let count = 0;
            for (const { name } of await indexedDB.databases()) {
                if (!name?.startsWith('or3-db')) continue;
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
                });
                const rows = await new Promise<Array<{ draft: { attachments: unknown[] } }>>((resolve, reject) => {
                    const request = db.transaction('current_workspace_tab_drafts', 'readonly').objectStore('current_workspace_tab_drafts').getAll();
                    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
                });
                count += rows.reduce((sum, row) => sum + row.draft.attachments.length, 0); db.close();
            }
            return count;
        });
    }

    test('reload chooses the highest journal sequence when IndexedDB keeps failing', async ({ page }, info) => {
        const input = page.getByRole('textbox', { name: 'Message input' });
        await input.fill('Earlier save');
        await expect.poll(() => savedTexts(page)).toContain('Earlier save');
        const latest = '1234567890123456789012345';
        // Recreate an older browser profile with several immutable keys for one writer.
        await page.evaluate(latest => {
            const prefix = 'or3:draft-restore:';
            const hint = Object.keys(sessionStorage).find(key => key.startsWith(prefix))!;
            const owner = hint.slice(prefix.length);
            const writerId = sessionStorage.getItem(hint)!;
            const tabId = decodeURIComponent(owner.split(':').at(-1)!);
            for (const sequence of [25, 9, 20]) {
                localStorage.setItem(`or3:tab-draft-journal:v2:${owner}:${writerId}:${sequence}`,
                    JSON.stringify({ tabId, writerId, sequence, updatedAt: 1, draft: {
                        version: 1, text: latest.slice(0, sequence), attachments: [], largeTextBlocks: [], updatedAt: 1,
                    } }));
            }
        }, latest);
        await page.addInitScript(() => {
            const put = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
                if (this.name === 'current_workspace_draft_versions') throw new DOMException('Synthetic quota', 'QuotaExceededError');
                return put.apply(this, args);
            };
        });
        await page.reload();
        await expect(input).toHaveText(latest, { timeout: 60_000 });
        const keys = await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('or3:tab-draft-journal:v2:')));
        expect(keys).toHaveLength(1);
        expect(keys[0]).toMatch(/:25$/);
        await info.attach('draft-journal-recovery', { contentType: 'application/json',
            body: JSON.stringify({ recovered: await input.innerText(), retained: keys.length }) });
    });

    test('sending after reload releases the restored version and Settings discards only a confirmed old copy', async ({ page }, info) => {
        await page.goto(`${chatPage}?workspace=1`);
        const input = page.getByRole('textbox', { name: 'Message input' });
        const message = 'journey:complete';
        const store = 'current_workspace_draft_versions';
        await expect(input).toBeVisible({ timeout: 60_000 });
        await input.fill(message);
        await expect.poll(() => savedTexts(page)).toContain(message);
        // Older installations can have a separate version with no send evidence.
        await page.evaluate(async store => {
            for (const { name } of await indexedDB.databases()) {
                if (!name?.startsWith('or3-db')) continue;
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const request = indexedDB.open(name);
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                });
                if (db.objectStoreNames.contains(store)) await new Promise<void>((resolve, reject) => {
                    const tx = db.transaction(store, 'readwrite');
                    const versions = tx.objectStore(store);
                    const read = versions.index('kind').get('version');
                    read.onsuccess = () => {
                        const row = read.result;
                        if (row?.draft) versions.put({ ...row, id: 'historical-copy', writer_id: 'historical',
                            draft: { ...row.draft, text: 'Keep until reviewed' } });
                    };
                    tx.oncomplete = () => resolve();
                    tx.onabort = () => reject(tx.error);
                });
                db.close();
            }
        }, store);
        await page.reload();
        await expect(input).toHaveText(message, { timeout: 60_000 });
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        await expect(page.locator('.cm-text-user').getByText(message, { exact: true })).toBeVisible();
        await expect.poll(() => savedTexts(page, store)).toEqual(['Keep until reviewed']);
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('button', { name: 'Saved drafts', exact: true }).click();
        const list = page.getByRole('list', { name: 'Saved draft versions' });
        await list.locator('summary').filter({ hasText: 'Keep until reviewed' }).click();
        await expect(list.locator('details p')).toHaveText('Keep until reviewed');
        await page.getByRole('button', { name: 'Discard copy' }).click();
        await page.getByRole('button', { name: 'Cancel', exact: true }).click();
        expect(await savedTexts(page, store)).toEqual(['Keep until reviewed']);
        await page.getByRole('button', { name: 'Discard copy' }).click();
        await page.getByRole('button', { name: 'Confirm discard' }).click();
        await expect(page.getByText('No older drafts saved.')).toBeVisible();
        expect(await savedTexts(page, store)).toEqual([]);
        await info.attach('draft-cleanup', { contentType: 'application/json',
            body: JSON.stringify({ sentAfterReload: true, preservedAlternative: true, remaining: await savedTexts(page, store) }) });
    });

    for (const text of ['', 'Draft with a selected prompt']) {
        test(`restores an unsent chat prompt after reload (${text ? 'with text' : 'empty'})`, async ({ page }) => {
            if (text) await page.getByRole('textbox', { name: 'Message input' }).fill(text);
            await page.getByRole('button', { name: 'Settings', exact: true }).click();
            await page.getByRole('button', { name: 'System prompt for this chat', exact: true }).click();
            await page.getByRole('button', { name: /Disabled Send no system prompt/ }).click();
            await page.getByRole('button', { name: 'Switch to no system prompt', exact: true }).click();
            await page.getByRole('button', { name: 'Close chat settings', exact: true }).click();
            await page.reload();
            const input = page.getByRole('textbox', { name: 'Message input' });
            await expect(input).toHaveText(text, { timeout: 60_000 });
            await page.getByRole('button', { name: 'Settings', exact: true }).click();
            await page.getByRole('button', { name: 'System prompt for this chat', exact: true }).click();
            await expect(page.getByRole('button', { name: /Disabled Send no system prompt/ }))
                .toHaveAttribute('aria-current', 'true');
        });
    }

    test('an interrupted draft read stays visible and retry restores the saved buffer', async ({ page }, info) => {
        const input = page.getByRole('textbox', { name: 'Message input' });
        const marker = 'Saved buffer before interrupted browser draft read';
        await input.fill(marker);
        await expect.poll(() => savedTexts(page)).toContain(marker);
        await page.addInitScript(() => {
            const originals = { getAll: IDBIndex.prototype.getAll, openCursor: IDBIndex.prototype.openCursor };
            for (const method of ['getAll', 'openCursor'] as const) {
                const original = originals[method];
                IDBIndex.prototype[method] = function (...args: unknown[]) {
                    if (this.objectStore.name === 'current_workspace_tab_drafts') {
                        throw new DOMException('Synthetic interrupted draft read', 'AbortError');
                    }
                    return Reflect.apply(original, this, args);
                } as typeof original;
            }
            (window as unknown as { restoreDraftReads: () => void }).restoreDraftReads = () => {
                IDBIndex.prototype.getAll = originals.getAll;
                IDBIndex.prototype.openCursor = originals.openCursor;
            };
        });
        await page.reload();
        await expect(input).toBeVisible({ timeout: 60_000 });
        await expect(page.getByText('Draft could not be restored', { exact: true }).first()).toBeVisible();
        await expect(input).toBeEmpty();
        expect(await savedTexts(page)).toContain(marker);
        // Closing the failed composer must not acknowledge an empty draft.
        await page.reload();
        await expect(page.getByText('Draft could not be restored', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
        expect(await savedTexts(page)).toContain(marker);
        await page.evaluate(() => (window as unknown as { restoreDraftReads: () => void }).restoreDraftReads());
        await retryDraftRestore(page, marker);
        await expect(input).toHaveText(marker);
        await expect(page.getByText('Draft could not be restored', { exact: true })).toHaveCount(0);
        await info.attach('interrupted-draft-read', { contentType: 'application/json',
            body: JSON.stringify({ stored: await savedTexts(page), restored: await input.innerText(), externalRequests: 'denied' }) });
    });

    test('an interrupted attachment read retains the reference and retry restores its preview', async ({ page }, info) => {
        const input = page.getByRole('textbox', { name: 'Message input' });
        const marker = 'Saved attachment survives interrupted local blob read';
        await input.fill(marker);
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
        await (await chooser).setFiles(fixturePng);
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
        const savedReferences = () => page.evaluate(async () => {
            let count = 0;
            const savedTabIds = new Set(Object.keys(localStorage).filter(key => key.startsWith('or3:workspace-tabs:v1:'))
                .flatMap(key => (JSON.parse(localStorage.getItem(key) ?? '{}').tabs ?? []).map((tab: { id: string }) => tab.id)));
            for (const { name } of await indexedDB.databases()) {
                if (!name?.startsWith('or3-db')) continue;
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const open = indexedDB.open(name); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
                });
                if (db.objectStoreNames.contains('current_workspace_tab_drafts')) {
                    const rows = await new Promise<Array<{ tab_id: string; draft: { attachments: unknown[] } }>>((resolve, reject) => {
                        const tx = db.transaction('current_workspace_tab_drafts', 'readonly'); const read = tx.objectStore('current_workspace_tab_drafts').getAll();
                        tx.oncomplete = () => resolve(read.result); tx.onabort = () => reject(tx.error);
                    });
                    count += rows.filter(row => savedTabIds.has(row.tab_id)).reduce((sum, row) => sum + row.draft.attachments.length, 0);
                }
                db.close();
            }
            return count;
        });
        await expect.poll(savedReferences).toBe(1);
        await page.addInitScript(() => {
            const probe = { reads: 0 };
            (window as unknown as { attachmentReadProbe: typeof probe }).attachmentReadProbe = probe;
            const original = IDBObjectStore.prototype.get;
            IDBObjectStore.prototype.get = function (...args: Parameters<typeof original>) {
                if (this.name === 'current_file_blobs' && localStorage.getItem('or3:recovery:blob-read-repaired') !== 'yes') {
                    probe.reads++;
                    throw new DOMException('Synthetic interrupted attachment read', 'AbortError');
                }
                return original.apply(this, args);
            };
            (window as unknown as { restoreAttachmentReads: () => void }).restoreAttachmentReads = () => {
                localStorage.setItem('or3:recovery:blob-read-repaired', 'yes'); IDBObjectStore.prototype.get = original;
            };
        });
        await info.attach('before-attachment-read-reload', { body: JSON.stringify({ references: await savedReferences(), texts: await savedTexts(page), layout: await page.evaluate(() => Object.fromEntries(Object.keys(localStorage).filter(key => key.startsWith('or3:workspace-tabs:v1:')).map(key => [key, localStorage.getItem(key)]))) }), contentType: 'application/json' });
        await page.reload();
        await expect(input).toBeVisible({ timeout: 60_000 });
        await info.attach('after-attachment-read-reload', { body: JSON.stringify({ references: await savedReferences(), texts: await savedTexts(page), reads: await page.evaluate(() => (window as unknown as { attachmentReadProbe: { reads: number } }).attachmentReadProbe.reads), layout: await page.evaluate(() => Object.fromEntries(Object.keys(localStorage).filter(key => key.startsWith('or3:workspace-tabs:v1:')).map(key => [key, localStorage.getItem(key)]))) }), contentType: 'application/json' });
        await expect.poll(() => page.evaluate(() => (window as unknown as { attachmentReadProbe: { reads: number } }).attachmentReadProbe.reads)).toBeGreaterThan(0);
        await expect(page.getByText('Draft could not be restored', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
        await expect(page.getByText('Attach these files again', { exact: true })).toHaveCount(0);
        expect(await savedReferences()).toBe(1);
        expect(await savedTexts(page)).toContain(marker);
        await page.reload();
        await expect(page.getByText('Draft could not be restored', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
        expect(await savedReferences()).toBe(1);
        await page.evaluate(() => (window as unknown as { restoreAttachmentReads: () => void }).restoreAttachmentReads());
        await retryDraftRestore(page, marker);
        await expect(input).toHaveText(marker);
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
        await page.reload();
        await expect(input).toHaveText(marker, { timeout: 60_000 });
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
        const evidencePath = info.outputPath('interrupted-attachment-read.json');
        await writeFile(evidencePath, JSON.stringify({ storedReferences: await savedReferences(),
            restoredText: await input.innerText(), externalRequests: 'denied', faultReadsConfirmed: true, layoutAcknowledged: true }, null, 2));
        await info.attach('interrupted-attachment-read', { path: evidencePath, contentType: 'application/json' });
    });

    test('refresh protects a valid draft too large for the unload journal while its save is interrupted', async ({ page }, info) => {
        const clientURL = draftRecoveryScripts.get(page)?.find(url => /\/db\/client\.ts(?:\?|$)/.test(url));
        expect(clientURL).toBeTruthy();
        await page.evaluate(async url => {
            const client = await import(url!); const db = client.getDb();
            const transaction = db.transaction.bind(db);
            const held: Array<{ args: unknown[]; resolve: (value: unknown) => void; reject: (reason: unknown) => void }> = [];
            // Hold before transaction entry. Suspending an individual put after
            // native transaction entry lets IDB auto-commit; repairing that put
            // directly bypasses the version/state transaction acknowledgment.
            db.transaction = (...args: unknown[]) => {
                const tables = args.slice(1, -1).flat() as Array<{ name?: string }>;
                if (!String(args[0]).startsWith('rw') || !tables.some(table => table.name === 'current_workspace_tab_drafts')) {
                    return transaction(...args);
                }
                return new Promise((resolve, reject) => { held.push({ args, resolve, reject }); });
            };
            (window as unknown as { interruptedDraftSave: { count: () => number; repair: () => Promise<void> } }).interruptedDraftSave = {
                count: () => held.length,
                repair: async () => {
                    db.transaction = transaction;
                    for (const { args, resolve, reject } of held.splice(0)) {
                        try { resolve(await transaction(...args)); } catch (error) { reject(error); }
                    }
                },
            };
        }, clientURL);
        const input = page.getByRole('textbox', { name: 'Message input' });
        const marker = 'Valid large draft pending local durability '.repeat(3_000);
        await input.fill(marker);
        await expect.poll(() => page.evaluate(() => (window as unknown as { interruptedDraftSave: { count: () => number } }).interruptedDraftSave.count())).toBeGreaterThan(0);
        const dialogs: string[] = [];
        page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
        await page.reload({ timeout: 10_000 }).catch(() => {});
        await expect(input).toBeVisible({ timeout: 60_000 });
        const receiptPath = info.outputPath('pending-large-unload-state.json');
        await writeFile(receiptPath, JSON.stringify({ dialogs, liveChars: (await input.innerText()).length,
            storedMarker: (await savedTexts(page)).includes(marker) }, null, 2));
        expect(dialogs).toEqual(['beforeunload']);
        expect(await page.evaluate(expected => document.querySelector('[aria-label="Message input"]')?.textContent === expected, marker)).toBe(true);
        await page.evaluate(() => (window as unknown as { interruptedDraftSave: { repair: () => Promise<void> } }).interruptedDraftSave.repair());
        await expect.poll(() => savedTexts(page)).toContain(marker);
        await page.reload();
        // The editor mounts before the asynchronous draft restore finishes. Compare the full
        // string (including trailing whitespace) without printing a 126 KB diff on failure.
        await expect.poll(() => input.evaluate((editor, expected) => editor.textContent === expected, marker),
            { timeout: 60_000 }).toBe(true);
        expect(dialogs).toEqual(['beforeunload']);
        const path = info.outputPath('interrupted-large-draft.json');
        await writeFile(path, JSON.stringify({ chars: marker.length, dialogs, recoveredChars: (await input.innerText()).length,
            externalRequests: 'denied', fault: 'deferred whole draft write before native transaction entry' }, null, 2));
        await info.attach('interrupted-large-draft', { path, contentType: 'application/json' });
    });

    test('refresh protects an attachment still hashing and reload restores it after completion', async ({ page }, info) => {
        const input = page.getByRole('textbox', { name: 'Message input' });
        const marker = 'Synthetic pending image draft'; await input.fill(marker);
        await expect.poll(() => savedTexts(page)).toContain(marker);
        await page.evaluate(image => {
            const digest = crypto.subtle.digest.bind(crypto.subtle);
            let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
            const probe = { entered: 0, completed: false, release };
            crypto.subtle.digest = async (...args: Parameters<typeof digest>) => {
                const input = args[1];
                if (probe.entered === 0 && input instanceof ArrayBuffer && input.byteLength === image.length
                    && new Uint8Array(input).every((byte, index) => byte === image[index])) {
                    probe.entered++; await gate;
                    const result = await digest(...args); probe.completed = true; return result;
                }
                return digest(...args);
            };
            (window as unknown as { pendingImageDraft: typeof probe }).pendingImageDraft = probe;
        }, Array.from(fixturePng.buffer));
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
        await (await chooser).setFiles(fixturePng);
        await expect.poll(() => page.evaluate(() => (window as unknown as { pendingImageDraft: { entered: number } }).pendingImageDraft.entered)).toBe(1);
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
        const dialogs: string[] = [];
        page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
        await page.reload({ timeout: 10_000 }).catch(() => {});
        expect(dialogs).toEqual(['beforeunload']);
        await expect(input).toHaveText(marker);
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
        await page.evaluate(() => (window as unknown as { pendingImageDraft: { release: () => void } }).pendingImageDraft.release());
        const references = () => savedAttachmentReferences(page);
        await expect.poll(references).toBe(1);
        await expect(input).toHaveText(marker);
        await expect.poll(() => savedTexts(page)).toContain(marker);
        const before = { texts: await savedTexts(page), references: await references(),
            layout: await page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.startsWith('or3:workspace-tabs:v1:')))) };
        await page.reload();
        await expect(input).toBeVisible({ timeout: 45_000 });
        const diagnostic = info.outputPath('pending-image-reload-state.json');
        await writeFile(diagnostic, JSON.stringify({ before, after: { texts: await savedTexts(page), references: await references(),
            layout: await page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.startsWith('or3:workspace-tabs:v1:')))) }, dialogs }, null, 2));
        await expect(input).toHaveText(marker, { timeout: 45_000 });
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
        expect(dialogs).toEqual(['beforeunload']);
        const path = info.outputPath('pending-image-unload.json');
        await writeFile(path, JSON.stringify({ dialogs, savedReferences: await references(), text: await input.innerText(),
            externalRequests: 'denied', fault: 'deferred local WebCrypto digest' }, null, 2));
        await info.attach('pending-image-unload', { path, contentType: 'application/json' });
    });

    test('a failed attachment save stays visible and retry persists its reference without another edit', async ({ page }, info) => {
        const marker = 'Synthetic retry attachment draft'; const input = page.getByRole('textbox', { name: 'Message input' });
        await input.fill(marker); await expect.poll(() => savedTexts(page)).toContain(marker);
        await page.evaluate(() => {
            const put = IDBObjectStore.prototype.put; let faults = 0;
            IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
                if (this.name === 'current_file_blobs' && faults++ === 0) throw new DOMException('Synthetic first attachment quota', 'QuotaExceededError');
                return put.apply(this, args);
            };
        });
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
        await (await chooser).setFiles(fixturePng);
        const retry = page.getByRole('button', { name: 'Retry', exact: true });
        await expect(retry).toBeVisible();
        expect(await savedAttachmentReferences(page)).toBe(0);
        await retry.click();
        await expect.poll(() => savedAttachmentReferences(page)).toBe(1);
        await expect(input).toHaveText(marker);
        await page.reload();
        await expect(input).toHaveText(marker, { timeout: 45_000 });
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
        const path = info.outputPath('attachment-save-retry.json');
        await writeFile(path, JSON.stringify({ savedReferences: await savedAttachmentReferences(page), restoredText: await input.innerText(),
            externalRequests: 'denied', fault: 'synthetic first native file_blobs put quota', noFurtherEditorEdit: true }, null, 2));
        await info.attach('attachment-save-retry', { path, contentType: 'application/json' });
    });

    test('an unresolved attachment failure stays visible after its transient toast expires', async ({ page }, info) => {
        const marker = 'Persistent rejected attachment buffer';
        const input = page.getByRole('textbox', { name: 'Message input' }); await input.fill(marker);
        await expect.poll(() => savedTexts(page)).toContain(marker);
        await page.evaluate(() => {
            const put = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
                if (this.name === 'current_file_blobs') throw new DOMException('Synthetic persistent attachment quota', 'QuotaExceededError');
                return put.apply(this, args);
            };
            (window as unknown as { restoreRejectedAttachmentPut: () => void }).restoreRejectedAttachmentPut = () => { IDBObjectStore.prototype.put = put; };
        });
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
        await (await chooser).setFiles(fixturePng);
        await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
        // Cross the real eight-second error-toast duration, without virtual-clock interference.
        await page.waitForTimeout(9_000);
        await openComposerWarnings(page);
        const notice = page.getByRole('alert').filter({ hasText: 'Attachments could not be saved' });
        const path = info.outputPath('persistent-attachment-failure.json');
        await writeFile(path, JSON.stringify({ savedReferences: await savedAttachmentReferences(page),
            visibleErrorNotice: await notice.count(), transientRetryButtons: await page.getByRole('button', { name: 'Retry', exact: true }).count(),
            externalRequests: 'denied', elapsedToastIntervalMs: 9_000 }, null, 2));
        await expect(notice).toBeVisible();
        await expect(notice).toContainText(fixturePng.name);
        await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
        await page.getByRole('button', { name: 'Remove image', exact: true }).click();
        await expect(notice).toHaveCount(0);
        await page.evaluate(() => (window as unknown as { restoreRejectedAttachmentPut: () => void }).restoreRejectedAttachmentPut());
        const reselection = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
        await (await reselection).setFiles(fixturePng);
        await expect.poll(() => savedAttachmentReferences(page)).toBe(1);
        await expect(notice).toHaveCount(0);
        await page.reload();
        await expect(input).toHaveText(marker, { timeout: 45_000 });
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
    });

    test('a partial composer attachment batch preserves its first file and retries the second with exact bytes', async ({ page }, info) => {
        const marker = 'Synthetic partial composer attachment batch'; const input = page.getByRole('textbox', { name: 'Message input' });
        await input.fill(marker); await expect.poll(() => savedTexts(page)).toContain(marker);
        const second = { ...fixturePng, name: 'synthetic-second-composer.png',
            buffer: Buffer.concat([fixturePng.buffer, Buffer.from('synthetic-second-composer-file')]) };
        await page.evaluate(secondSize => {
            // Hashing runs concurrently. Target the second fixture regardless of write order.
            const put = IDBObjectStore.prototype.put; let failed = false;
            IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
                if (this.name === 'current_file_blobs' && !failed && args[0]?.blob?.size === secondSize) {
                    failed = true;
                    throw new DOMException('Synthetic second composer file quota', 'QuotaExceededError');
                }
                return put.apply(this, args);
            };
        }, second.buffer.length);
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
        await (await chooser).setFiles([fixturePng, second]);
        await openComposerWarnings(page);
        const notice = page.getByRole('alert').filter({ hasText: 'Attachments could not be saved' });
        await expect(notice).toContainText(second.name);
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toHaveCount(2);
        await expect.poll(() => savedAttachmentReferences(page)).toBe(1);
        await page.getByRole('button', { name: 'Retry', exact: true }).click();
        await expect.poll(() => savedAttachmentReferences(page)).toBe(2);
        await expect(notice).toHaveCount(0);
        const savedBytes = await page.evaluate(async () => {
            const bytes: number[][] = [];
            for (const { name } of await indexedDB.databases()) {
                if (!name?.startsWith('or3-db')) continue;
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
                });
                const rows = await new Promise<Array<{ blob: Blob }>>((resolve, reject) => {
                    const request = db.transaction('current_file_blobs', 'readonly').objectStore('current_file_blobs').getAll();
                    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
                });
                for (const row of rows) bytes.push(Array.from(new Uint8Array(await row.blob.arrayBuffer())));
                db.close();
            }
            return bytes;
        });
        expect(savedBytes).toHaveLength(2);
        expect(savedBytes).toEqual(expect.arrayContaining([Array.from(fixturePng.buffer), Array.from(second.buffer)]));
        await page.reload();
        await expect(input).toHaveText(marker, { timeout: 45_000 });
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toHaveCount(2);
        await expect(notice).toHaveCount(0);
        const path = info.outputPath('partial-composer-batch.json');
        await writeFile(path, JSON.stringify({ savedReferences: await savedAttachmentReferences(page), exactByteLengths: savedBytes.map(bytes => bytes.length),
            firstReferenceSurvivedSecondQuota: true, reloadImageCount: 2, externalRequests: 'denied' }, null, 2));
        await info.attach('partial-composer-batch', { path, contentType: 'application/json' });
    });

    test('a failed tab layout save keeps its warning and retry restores the new draft after reload', async ({ page }, info) => {
        await page.evaluate(() => {
            const original = Storage.prototype.setItem;
            Storage.prototype.setItem = function (key, value) {
                if (key.startsWith('or3:workspace-tabs:v1:')) throw new DOMException('Synthetic layout quota', 'QuotaExceededError');
                return original.call(this, key, value);
            };
            (window as unknown as { restoreRecoveryLayout: () => void }).restoreRecoveryLayout = () => { Storage.prototype.setItem = original; };
        });
        await page.locator('.workspace-tab-new').click();
        const input = page.getByRole('textbox', { name: 'Message input' });
        await input.fill('New tab layout recovery marker');
        const notice = page.getByText('Tab layout could not be saved', { exact: true });
        await expect(notice).toBeVisible();
        // This is the product notice's expiry boundary, not a save-completion wait.
        await page.waitForTimeout(6000);
        await expect(notice).toBeVisible();
        await page.evaluate(() => (window as unknown as { restoreRecoveryLayout: () => void }).restoreRecoveryLayout());
        await page.getByRole('button', { name: 'Retry', exact: true }).click();
        await expect(notice).toBeHidden();
        await expect.poll(() => savedTexts(page)).toContain('New tab layout recovery marker');
        await page.reload();
        await expect(input).toHaveText('New tab layout recovery marker', { timeout: 60_000 });
        await info.attach('layout-quota-retry', { body: JSON.stringify({ recovered: await input.textContent(), warningRetainedPastDefaultDuration: true }), contentType: 'application/json' });
    });

    test('an oversized draft reports failure and keeps its last durable copy until reduced', async ({ page }, info) => {
        const input = page.getByRole('textbox', { name: 'Message input' });
        await input.fill('Last durable draft before size limit');
        await expect.poll(() => savedTexts(page)).toContain('Last durable draft before size limit');
        // Text plus editor JSON exceed the existing 500k serialized-character cap.
        const largeInputStarted = Date.now();
        await input.fill('x'.repeat(260_000));
        const inputFilledAt = Date.now();
        // Chromium may finish laying out this large contenteditable after fill
        // returns. Wait for the real notice, then cross its removal transition.
        await expect(page.getByText('Draft could not be saved', { exact: true })).toBeVisible({ timeout: 15_000 });
        const warningVisibleAt = Date.now();
        await page.waitForTimeout(500);
        await expect(page.getByText('Draft could not be saved', { exact: true })).toBeVisible();
        await expect.poll(() => savedTexts(page)).toEqual(['Last durable draft before size limit']);
        expect(await input.evaluate(element => element.textContent?.length)).toBe(260_000);
        await input.fill('Reduced draft recovers after size limit');
        await expect.poll(() => savedTexts(page)).toContain('Reduced draft recovers after size limit');
        await expect(page.getByText('Draft could not be saved', { exact: true })).toBeHidden();
        await page.reload();
        await expect(input).toHaveText('Reduced draft recovers after size limit', { timeout: 60_000 });
        const receipt = info.outputPath('oversized-draft-recovery.json');
        await writeFile(receipt, JSON.stringify({ oversizedCharacters: 260_000, retainedPriorCopy: true,
            fillMs: inputFilledAt - largeInputStarted, warningAfterFillMs: warningVisibleAt - inputFilledAt,
            retainedPastRemovalTransition: true, recovered: await input.textContent() }, null, 2));
        await info.attach('oversized-draft-recovery', { path: receipt, contentType: 'application/json' });
    });

    test('a failed layout save protects a new tab draft from refresh until retry succeeds', async ({ page }, info) => {
        await page.evaluate(() => {
            const original = Storage.prototype.setItem;
            Storage.prototype.setItem = function (key, value) {
                if (key.startsWith('or3:workspace-tabs:v1:')) throw new DOMException('Synthetic layout quota', 'QuotaExceededError');
                return original.call(this, key, value);
            };
            (window as unknown as { restoreRecoveryLayout: () => void }).restoreRecoveryLayout = () => { Storage.prototype.setItem = original; };
        });
        await page.locator('.workspace-tab-new').click();
        const input = page.getByRole('textbox', { name: 'Message input' });
        await input.fill('Refresh protected new tab draft');
        await expect(page.getByText('Tab layout could not be saved', { exact: true })).toBeVisible();
        const dialogs: string[] = [];
        page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
        await page.reload({ timeout: 10_000 }).catch(() => {});
        expect(dialogs).toEqual(['beforeunload']);
        await expect(input).toHaveText('Refresh protected new tab draft');
        await page.evaluate(() => (window as unknown as { restoreRecoveryLayout: () => void }).restoreRecoveryLayout());
        await page.getByRole('button', { name: 'Retry', exact: true }).click();
        await expect.poll(() => savedTexts(page)).toContain('Refresh protected new tab draft');
        await page.reload();
        await expect(input).toHaveText('Refresh protected new tab draft', { timeout: 60_000 });
        await info.attach('layout-refresh-guard', { body: JSON.stringify({ dialogs, recovered: await input.textContent() }), contentType: 'application/json' });
    });

    for (const failIndexedDb of [false, true]) test(`full localStorage with IndexedDB ${failIndexedDb ? 'rejected then retried' : 'available'} preserves the draft`, async ({ page }, info) => {
        const quota = await page.evaluate((failIndexedDb) => {
            const chunk = 'x'.repeat(64 * 1024);
            let chunks = 0;
            let exceeded = false;
            // At most 10 MiB of synthetic characters; never fill disk/IndexedDB.
            for (; chunks < 160; chunks++) {
                try { localStorage.setItem(`or3:e2e:quota-fill:${chunks}`, chunk); }
                catch (error) { exceeded = error instanceof DOMException && error.name === 'QuotaExceededError'; break; }
            }
            const original = IDBObjectStore.prototype.put;
            if (failIndexedDb) IDBObjectStore.prototype.put = function (...args: Parameters<typeof original>) {
                if (this.name === 'current_workspace_tab_drafts') throw new DOMException('Synthetic draft storage full', 'QuotaExceededError');
                return original.apply(this, args);
            };
            (window as unknown as { releaseRecoveryQuota: () => void }).releaseRecoveryQuota = () => {
                for (const key of Object.keys(localStorage)) if (key.startsWith('or3:e2e:quota-fill:')) localStorage.removeItem(key);
                IDBObjectStore.prototype.put = original;
            };
            return { exceeded, chunks, characters: chunks * chunk.length };
        }, failIndexedDb);
        expect(quota.exceeded).toBe(true);
        const text = `Recover full-storage draft ${failIndexedDb}`;
        const input = page.getByRole('textbox', { name: 'Message input' });
        await input.fill(text);
        if (failIndexedDb) {
            await expect(page.getByText('Draft could not be saved', { exact: true })).toBeVisible();
            expect(await savedTexts(page)).not.toContain(text);
            await expect(input).toHaveText(text);
            const dialogs: string[] = [];
            page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
            await page.reload({ timeout: 10_000 }).catch(() => {});
            expect(dialogs).toEqual(['beforeunload']);
            await expect(input).toHaveText(text);
            await page.evaluate(() => (window as unknown as { releaseRecoveryQuota: () => void }).releaseRecoveryQuota());
            await page.getByRole('button', { name: 'Retry', exact: true }).click();
        }
        await expect.poll(() => savedTexts(page)).toContain(text);
        const before = await page.evaluate(() => Object.fromEntries(Object.keys(localStorage)
            .filter(key => key.startsWith('or3:workspace-tabs:') || key.startsWith('or3:tab-draft-journal:'))
            .map(key => [key, localStorage.getItem(key)])));
        await info.attach('quota-before-reload-layout', { body: JSON.stringify(before), contentType: 'application/json' });
        await page.reload();
        const after = await page.evaluate(() => Object.fromEntries(Object.keys(localStorage)
            .filter(key => key.startsWith('or3:workspace-tabs:') || key.startsWith('or3:tab-draft-journal:'))
            .map(key => [key, localStorage.getItem(key)])));
        await info.attach('quota-after-reload-layout', { body: JSON.stringify({ after, savedTexts: await savedTexts(page) }), contentType: 'application/json' });
        await expect(input).toHaveText(text, { timeout: 60_000 });
        await info.attach('bounded-storage-quota', { body: JSON.stringify({ ...quota, indexedDbFaultInjected: failIndexedDb, recovered: text }), contentType: 'application/json' });
    });
});

for (const savedWidth of [null, 'NaN']) {
    test(`desktop startup reserves the sidebar through hydration and viewport changes (${savedWidth ?? 'fresh'})`, async ({ page }, info) => {
        await page.setViewportSize({ width: 1350, height: 940 });
        if (savedWidth !== null) {
            await page.addInitScript(value => localStorage.setItem('sidebar:width', value), savedWidth);
        }
        let release!: () => void;
        const scriptsReady = new Promise<void>(resolve => { release = resolve; });
        await page.route('**/_nuxt/*.js', async route => {
            await scriptsReady;
            await route.continue();
        });
        const bounds = () => page.locator('#sidebar').evaluate(element => {
            const sidebar = element.getBoundingClientRect();
            const rail = element.querySelector('#sidebar-content-collapsed')?.getBoundingClientRect();
            const bottom = element.querySelector('#bottom-nav')?.getBoundingClientRect();
            return { width: sidebar.width, height: sidebar.height, railHeight: rail?.height, bottom: bottom?.bottom };
        });
        // The theme's interface scale renders the shell through CSS zoom on <body>.
        const scaledWidth = async () => 320 * await page.evaluate(() => Number(getComputedStyle(document.body).zoom) || 1);
        try {
            await page.goto('/chat', { waitUntil: 'commit' });
            await expect(page.locator('#sidebar')).toBeVisible();
            const initial = await bounds();
            expect(initial.width).toBeCloseTo(await scaledWidth(), 1);
            expect(initial.height).toBe(940);
            expect(initial.railHeight).toBeGreaterThan(800);
            release();
            await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
            await expect(page.locator('#nav-scroll-area')).toBeVisible();
            const hydrated = await bounds();
            expect(hydrated.width).toBeCloseTo(await scaledWidth(), 1);
            if (initial.bottom !== undefined && hydrated.bottom !== undefined) {
                expect(Math.abs(hydrated.bottom - initial.bottom)).toBeLessThanOrEqual(2);
            }
            await page.getByRole('button', { name: 'Dismiss welcome', exact: true }).click();
            await page.setViewportSize({ width: 390, height: 740 });
            await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
            await expect(page.locator('#sidebar')).toBeVisible();
            await page.setViewportSize({ width: 1350, height: 940 });
            await expect.poll(async () => (await bounds()).width - await scaledWidth()).toBeCloseTo(0, 1);
            await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
            await info.attach('sidebar-startup-bounds', { body: JSON.stringify({ initial, hydrated, resized: await bounds() }), contentType: 'application/json' });
            const shot = info.outputPath('sidebar-startup.png');
            await page.screenshot({ path: shot, animations: 'disabled' });
            await info.attach('sidebar-startup', { path: shot, contentType: 'image/png' });
        } finally {
            release();
        }
    });
}

test('cold desktop startup keeps the navigation rail stable', async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1350, height: 940 });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
        offline: false, latency: 40,
        downloadThroughput: 1_500_000, uploadThroughput: 750_000,
    });
    await page.addInitScript(() => {
        const proof = { shifts: [] as Array<{ value: number; sources: unknown[] }> };
        Object.assign(window, { __or3SidebarStartupProof: proof });
        new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
                const shift = entry as PerformanceEntry & { value: number; hadRecentInput: boolean; sources: Array<{ node: HTMLElement; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }> };
                if (shift.hadRecentInput) continue;
                proof.shifts.push({ value: shift.value, sources: shift.sources.map(source => ({
                    id: source.node?.id, tag: source.node?.tagName,
                    class: source.node?.className,
                    previous: source.previousRect.toJSON(), current: source.currentRect.toJSON(),
                })) });
            }
        }).observe({ type: 'layout-shift', buffered: true });
    });
    await page.goto('/chat');
    // Throttled hydration of the unbundled dev server is slow; layout stability is under test.
    await expect(page.getByRole('button', { name: 'Dismiss welcome', exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('#bottom-nav')).toBeVisible();
    await page.evaluate(async () => { await document.fonts.ready; await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))); });
    await expect.poll(() => page.locator('#bottom-nav').evaluate(node => node.getBoundingClientRect().bottom)).toBe(940);
    const proof = await page.evaluate(() => (window as unknown as { __or3SidebarStartupProof: { shifts: Array<{ value: number; sources: unknown[] }> } }).__or3SidebarStartupProof);
    const proofPath = info.outputPath('cold-sidebar-layout.json');
    await writeFile(proofPath, JSON.stringify(proof, null, 2));
    await info.attach('cold-sidebar-layout', { path: proofPath, contentType: 'application/json' });
    const screenshot = info.outputPath('cold-sidebar.png');
    await page.screenshot({ path: screenshot });
    await info.attach('cold-sidebar', { path: screenshot, contentType: 'image/png' });
    expect(proof.shifts.reduce((total, shift) => total + shift.value, 0)).toBeLessThan(0.03);
});

test('missing chat deep links return to a usable workspace', async ({ page }, info) => {
    await page.goto(`${chatPage}?workspace=1`);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 60_000 });
    const missingId = 'journey-chat-does-not-exist';
    await page.goto(`/chat/${missingId}`);
    await expect(page).toHaveURL(/\/chat$/);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
    await info.attach('missing-chat-recovery', {
        contentType: 'application/json', body: JSON.stringify({ missingId, recoveredUrl: page.url() }),
    });
});

test('project chat uploads become sources automatically without duplicate bindings', async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.goto(`${chatPage}?project=1`);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 60_000 });
    const sources = () => page.evaluate(async () => {
        for (const { name } of await indexedDB.databases()) {
            if (!name) continue;
            const db = await new Promise<IDBDatabase>(resolve => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); });
            if (!db.objectStoreNames.contains('current_posts')) { db.close(); continue; }
            const rows = await new Promise<Array<{ id: string; title: string; postType: string; content: string; deleted: boolean }>>(resolve => {
                const request = db.transaction('current_posts', 'readonly').objectStore('current_posts').getAll();
                request.onsuccess = () => resolve(request.result);
            });
            db.close();
            const result = rows.filter(row => !row.deleted && row.postType === 'or3:project-source' && row.title === 'workspace-journey-project')
                .map(row => ({ id: row.id, ...JSON.parse(row.content) }));
            if (result.length) return result;
        }
        return [];
    });
    const original = await sources();
    expect(original.length).toBeGreaterThan(0);
    const freshImage = { name: 'automatic-project.png', mimeType: 'image/png', buffer: Buffer.concat([fixturePng.buffer, Buffer.from('automatic source fixture')]) };
    for (const [index, upload] of [freshImage, { ...freshImage, name: 'same-bytes-renamed.png' }, fixturePng].entries()) {
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
        await (await chooser).setFiles(upload);
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
        await send(page, `Project upload ${index + 1}`);
        await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
        await expect.poll(async () => (await sources()).length).toBe(original.length + 1);
        await expect(page.getByLabel('Attachment destination')).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Add attachments to project knowledge', exact: true })).toHaveCount(0);
    }
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
    await (await chooser).setFiles({ name: 'automatic-project.txt', mimeType: 'text/plain', buffer: Buffer.from('Automatically reusable project text source.') });
    await expect(page.getByRole('button', { name: 'Remove automatic-project.txt', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect.poll(async () => (await sources()).length).toBe(original.length + 2);
    await expect.poll(async () => (await sources()).find(source => source.title === 'automatic-project.txt')?.revisions[0]?.status, { timeout: 45_000 }).toBe('ready');
    const finalSources = await sources();
    expect(new Set(finalSources.map(source => source.item_id)).size).toBe(finalSources.length);
    for (const source of original) expect(finalSources.find(row => row.id === source.id)).toEqual(source);
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
    expect(await sources()).toEqual(finalSources);
    await info.attach('automatic-project-sources', { contentType: 'application/json', body: JSON.stringify(finalSources) });
    const shot = info.outputPath('automatic-project-attachments.png');
    await page.screenshot({ path: shot, animations: 'disabled' });
    await info.attach('automatic-project-attachments', { path: shot, contentType: 'image/png' });
});

for (const mode of ['native', 'picker-file-expires', 'reader-fails', 'both-reads-fail'] as const) {
    test(`composer PNG send: ${mode}`, { tag: '@workspace-recovery' }, async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.context().route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1'
            ? route.continue() : route.abort('blockedbyclient'));
        const dbModule = page.waitForRequest(request => /\/db\/client\.ts(?:\?|$)/.test(request.url()));
        const hookModule = mode === 'native'
            ? page.waitForRequest(request => /\/core\/hooks\/useHooks\.ts(?:\?|$)/.test(request.url()))
            : undefined;
        await page.goto(`${chatPage}?attachment=1&workspace=1`);
        const pane = page.locator('.chat-container-root:visible').first();
        const input = pane.getByRole('textbox', { name: 'Message input' });
        const prompt = 'Describe this synthetic PNG.';
        await expect(input).toBeVisible({ timeout: 45_000 });
        const send = pane.getByRole('button', { name: 'Send message', exact: true });
        let releaseCatalog: (() => void) | undefined;
        if (hookModule || mode === 'picker-file-expires') {
            await input.fill('Start the conversation.');
            await send.click();
            await expect(pane.getByText('Hello from deterministic stream.', { exact: true })).toBeVisible();
        }
        if (hookModule) {
            await page.getByRole('button', { name: 'New split', exact: true }).click();
            await expect(page.locator('.chat-container-root:visible')).toHaveCount(2);
            // Keep cataloging pending after the PNG bytes have been saved.
            const catalogGate = new Promise<void>(resolve => { releaseCatalog = resolve; });
            await page.exposeFunction('holdPngCatalog', () => catalogGate);
            await page.evaluate(async ({ url, name }) => {
                const { useHooks } = await import(url) as typeof import('~/core/hooks/useHooks');
                useHooks().addAction('workspace.files:action:before', event => {
                    if (event.after?.file?.name === name)
                        return (window as unknown as { holdPngCatalog: () => Promise<void> }).holdPngCatalog();
                });
            }, { url: (await hookModule).url(), name: fixturePng.name });
            await input.focus();
            await input.evaluate((element, bytes) => {
                const clipboardData = new DataTransfer();
                clipboardData.items.add(new File([Uint8Array.from(bytes)], 'composer.png', { type: 'image/png' }));
                element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
            }, [...fixturePng.buffer]);
        } else {
            const chooser = page.waitForEvent('filechooser');
            await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
            await (await chooser).setFiles(fixturePng);
        }
        await input.fill(prompt);
        const attachment = pane.getByRole('button', { name: 'Remove image', exact: true });
        await expect(attachment).toBeVisible();
        const dbUrl = (await dbModule).url();
        await expect.poll(() => page.evaluate(async ({ url, name }) => {
            const { getDb } = await import(url) as typeof import('~/db/client');
            const db = getDb();
            const meta = await db.file_meta.filter(row => row.name === name && !row.deleted).first();
            return meta ? Boolean(await db.file_blobs.get(meta.hash)) : false;
        }, { url: dbUrl, name: fixturePng.name }), { timeout: 20_000 }).toBe(true);
        if (releaseCatalog) {
            try {
                await expect(send).toBeDisabled();
                await expect(send).toHaveAttribute('aria-busy', 'true');
            } finally {
                releaseCatalog();
            }
        }

        // Fault only the send-time read. The picker-expiry case simulates
        // an OS-backed File losing its source after attachment intake, while
        // a byte-backed Blob remains readable.
        const requests: unknown[] = [];
        let releaseReply!: () => void;
        const replyGate = new Promise<void>(resolve => { releaseReply = resolve; });
        await page.exposeFunction('recordPngSend', async (body: unknown) => {
            requests.push(body);
            await replyGate;
        });
        await page.evaluate(({ mode, size }) => {
            const isFixture = (blob: Blob) => blob.type === 'image/png' && blob.size === size
                && (mode !== 'picker-file-expires' || blob instanceof File);
            const fetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
                const url = input instanceof Request ? input.url : String(input);
                if (url.includes('/api/__or3-e2e/chat/completions') && typeof init?.body === 'string') {
                    await (window as unknown as { recordPngSend: (body: unknown) => Promise<void> })
                        .recordPngSend(JSON.parse(init.body));
                }
                return fetch(input, init);
            };

            if (mode === 'native') return;
            const failedReaders = new WeakSet<Blob>();
            const read = FileReader.prototype.readAsDataURL;
            FileReader.prototype.readAsDataURL = function (blob) {
                if (!isFixture(blob)) return read.call(this, blob);
                failedReaders.add(blob);
                queueMicrotask(() => this.dispatchEvent(new ProgressEvent('error')));
            };
            if (mode === 'both-reads-fail' || mode === 'picker-file-expires') {
                const arrayBuffer = Blob.prototype.arrayBuffer;
                Blob.prototype.arrayBuffer = function () {
                    if (!failedReaders.has(this)) return arrayBuffer.call(this);
                    return Promise.reject(new DOMException('Synthetic unreadable PNG', 'NotReadableError'));
                };
            }
        }, { mode, size: fixturePng.buffer.length });

        await expect(send).toBeEnabled();
        if (mode === 'native') await input.press('Enter');
        else await send.click();
        if (mode === 'both-reads-fail') {
            await expect(page.getByText('Attachment could not be read', { exact: true }).first()).toBeVisible();
            await expect(input).toHaveText(prompt);
            await expect(attachment).toBeVisible();
            await expect(page.locator('.cm-text-user').getByText(prompt, { exact: true })).toHaveCount(0);
            expect(requests).toHaveLength(0);
        } else {
            try {
                await expect.poll(() => requests.length).toBe(1);
                await expect(input).toHaveText('');
                await expect(attachment).toHaveCount(0);
            } finally {
                releaseReply();
            }
            await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toHaveCount(mode === 'native' || mode === 'picker-file-expires' ? 2 : 1);
            expect(requests).toHaveLength(1);
            expect(requests[0]).toMatchObject({
                messages: expect.arrayContaining([{
                    role: 'user',
                    content: expect.arrayContaining([
                        { type: 'text', text: prompt },
                        { type: 'image_url', image_url: { url: `data:image/png;base64,${fixturePng.buffer.toString('base64')}` } },
                    ]),
                }]),
            });
        }
        if (mode === 'native') {
            const card = pane.getByRole('button', { name: 'View attachment 1' });
            await card.hover();
            await page.screenshot({ path: info.outputPath('split-pane-thumbnail-hover.png') });
            await card.click();
            await expect(card).toHaveCount(0);
        }
        await info.attach('png-send', { contentType: 'application/json', body: JSON.stringify({ mode, requests }) });
    });
}

for (const resizeFails of [false, true]) {
    test(`a sent PNG opens its expanded preview (resize failure: ${resizeFails})`, { tag: '@workspace-recovery' }, async ({ page }) => {
        test.setTimeout(90_000);
        await page.goto(`${chatPage}?attachment=1&workspace=1`);
        const pane = page.locator('.chat-container-root:visible').first();
        const send = pane.getByRole('button', { name: 'Send message', exact: true });
        const input = pane.getByRole('textbox', { name: 'Message input' });
        await expect(input).toBeVisible({ timeout: 45_000 });
        await input.fill('Start the conversation.');
        await send.click();
        await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toHaveCount(1);

        const base64 = await page.evaluate(() => {
            const canvas = document.createElement('canvas');
            canvas.width = 1200;
            canvas.height = 900;
            const context = canvas.getContext('2d')!;
            context.fillStyle = '#946f67';
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.fillStyle = '#b3c6aa';
            context.fillRect(100, 50, 500, 400);
            return canvas.toDataURL('image/png').split(',')[1]!;
        });
        const chooser = page.waitForEvent('filechooser');
        await pane.getByRole('button', { name: 'Add attachments', exact: true }).click();
        await (await chooser).setFiles({ name: 'expand-preview.png', mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') });
        await input.fill('Describe the attached image.');
        await send.click({ timeout: 20_000 });
        await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toHaveCount(2);
        const card = pane.getByRole('button', { name: 'View attachment 1' });
        await expect.poll(() => card.locator('img').evaluateAll(images =>
            images.some(image => (image as HTMLImageElement).naturalWidth > 0))).toBe(true);

        if (resizeFails) await page.evaluate(() => {
            // Fail only the resized gallery image, not the real stored PNG or
            // the already working small thumbnail.
            const real = OffscreenCanvas.prototype.convertToBlob;
            OffscreenCanvas.prototype.convertToBlob = function (options) {
                if (this.width !== 480) return real.call(this, options);
                return Promise.resolve(new Blob([
                    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
                ], { type: 'image/png' }));
            };
        });
        await card.click();
        const image = pane.locator('.message-attachment-image');
        await expect(image).toHaveCSS('object-fit', 'contain');
        await expect.poll(() => image.evaluateAll(images =>
            (images[0] as HTMLImageElement | undefined)?.naturalWidth || 0)).toBeGreaterThanOrEqual(resizeFails ? 1200 : 480);
        const pending = page.waitForEvent('download');
        await pane.getByRole('button', { name: 'Download original', exact: true }).click();
        const download = await pending;
        expect(download.suggestedFilename()).toBe('expand-preview.png');
        expect((await readFile(await download.path())).equals(Buffer.from(base64, 'base64'))).toBe(true);
    });
}

for (const theme of ['blank', 'retro', 'cyberpunk']) {
    test(`${theme} mobile keyboard keeps the composer close to the visible bottom`, async ({ page }, info) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.context().addCookies([{ name: 'or3_active_theme', value: theme, domain: '127.0.0.1', path: '/' }]);
        await page.addInitScript((theme) => {
            localStorage.setItem('activeTheme', theme);
            // Model Safari's visual viewport shrinking without resizing layout/dvh.
            const viewport = window.visualViewport!;
            Object.defineProperty(viewport, 'height', {
                get: () => innerHeight - (document.activeElement instanceof HTMLElement &&
                    (document.activeElement.isContentEditable || document.activeElement.matches('input, textarea')) ? 320 : 0),
            });
            for (const event of ['focusin', 'focusout']) {
                window.addEventListener(event, () => viewport.dispatchEvent(new Event('resize')));
            }
        }, theme);
        await page.goto(chatPage);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 60_000 });
        await page.goto('/chat');
        const input = page.getByRole('textbox', { name: 'Message input' });
        await expect(input).toBeVisible({ timeout: 60_000 });
        const gap = () => page.evaluate(() => {
            const frame = document.querySelector('#page-container')!.getBoundingClientRect();
            const composer = document.querySelector('.chat-input')!.getBoundingClientRect();
            return frame.bottom - composer.bottom;
        });
        const closedGap = await gap();
        await input.click();
        await expect.poll(() => page.locator('#page-container').evaluate(element => element.getBoundingClientRect().height)).toBe(524);
        await expect.poll(gap).toBeLessThanOrEqual(10);
        expect(await gap()).toBeGreaterThanOrEqual(6);
        const path = info.outputPath(`keyboard-gap-${theme}.png`);
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('keyboard-gap', { path, contentType: 'image/png' });
        await input.fill('Keyboard spacing draft');
        await input.press('End');
        await input.press('Enter');
        await input.pressSequentially('Second line');
        await expect(input).toContainText('Second line');
        await input.press('ControlOrMeta+z');
        await expect(input).not.toContainText('Second line');
        await input.press('ControlOrMeta+Shift+z');
        await expect(input).toContainText('Second line');
        await input.fill('Keyboard spacing draft');
        await input.blur();
        await expect.poll(() => page.locator('#page-container').evaluate(element => element.getBoundingClientRect().height)).toBe(844);
        await expect.poll(gap).toBeCloseTo(closedGap, 0);
        await expect(input).toHaveText('Keyboard spacing draft');
        await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
        const nav = page.getByRole('navigation', { name: 'Sidebar navigation' });
        await expect(nav).toBeVisible();
        const search = page.getByRole('textbox', { name: 'Filter sidebar by title', exact: true });
        await search.fill('Sidebar typing remains visible');
        await expect.poll(() => page.locator('#page-container').evaluate(element => element.getBoundingClientRect().height)).toBe(524);
        await expect(nav).toBeHidden();
        await expect(search).toBeInViewport();
        const sidebarPath = info.outputPath(`sidebar-keyboard-${theme}.png`);
        await page.locator('#page-container').screenshot({ path: sidebarPath, animations: 'disabled' });
        await info.attach('sidebar-keyboard', { path: sidebarPath, contentType: 'image/png' });
        await search.blur();
        await expect(nav).toBeVisible();
        await expect(search).toHaveValue('Sidebar typing remains visible');
    });
}

test('Home shows pinned chats and documents only in Pinned', async ({ page }) => {
    await page.route('**openrouter.ai/**', route => route.abort());
    await page.goto(`${chatPage}?project=1`);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 60_000 });
    await page.goto('/chat');
    const navigation = page.getByRole('complementary', { name: 'Navigation' });
    const titles = ['Saffron project chat', 'Workspace evidence'];
    const row = (title: string) => navigation.getByRole('button', { name: `Open ${title}`, exact: true });
    async function expectSingleRow(title: string) {
        // Outgoing and incoming rows briefly coexist while changing sections or filtering.
        await expect(row(title)).toHaveCount(1);
        await expect(row(title)).toBeVisible();
    }
    async function changePin(title: string, action: 'Pin' | 'Unpin') {
        await expectSingleRow(title);
        await row(title).hover();
        await navigation.getByRole('button', { name: `Actions for ${title}`, exact: true }).click();
        await page.getByRole('button', { name: action, exact: true }).click();
    }

    for (const title of titles) await changePin(title, 'Pin');
    const pinned = navigation.getByRole('button', { name: 'Pinned', exact: true });
    await expect(pinned).toBeVisible();
    for (const title of titles) await expect(row(title)).toHaveCount(1);

    const search = navigation.getByRole('textbox', { name: 'Filter sidebar by title', exact: true });
    await search.fill(titles[1]!);
    await expect(row(titles[0]!)).toHaveCount(0);
    await expectSingleRow(titles[1]!);
    await search.clear();
    await expectSingleRow(titles[0]!);

    await pinned.click();
    for (const title of titles) await expect(row(title)).toHaveCount(0);
    await pinned.click();
    for (const title of titles) await changePin(title, 'Unpin');
    await expect(pinned).toHaveCount(0);
    for (const title of titles) await expectSingleRow(title);
});

test('sidebar chat and document switching keeps the workspace mounted without a page reload', async ({ page }, info) => {
    test.setTimeout(120_000);
    const serverRenderErrors: string[] = [];
    page.on('console', message => {
        if (message.type() === 'error' && message.text().includes('ssr:error')) serverRenderErrors.push(message.text());
    });
    await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
    await page.route('**openrouter.ai/**', route => route.abort());
    await page.goto(`${chatPage}?project=1`);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 60_000 });
    // Use the real entry route after seeding the local workspace.
    await page.goto('/chat');
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 60_000 });
    await page.evaluate(() => {
        Object.assign(window, { __navigationSession: 'preserved' });
        document.querySelector('#main-content')!.setAttribute('data-navigation-session', 'preserved');
    });
    const navigations: string[] = [];
    page.on('request', request => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations.push(request.url());
    });
    const sidebar = page.locator('.unified-sb-item');
    for (let index = 0; index < 3; index++) {
        await sidebar.filter({ hasText: 'Saffron project chat' }).first().click();
        const input = page.getByRole('textbox', { name: 'Message input' });
        await expect(input).toBeVisible();
        if (index === 0) await input.fill('Preserve this unsent navigation draft.');
        await sidebar.filter({ hasText: 'Workspace evidence' }).first().click();
        await expect(page.getByRole('textbox', { name: 'Document body' })).toBeVisible({ timeout: 30_000 });
        expect(navigations).toEqual([]);
        expect(await page.evaluate(() => (window as unknown as { __navigationSession?: string }).__navigationSession)).toBe('preserved');
        await expect(page.locator('#main-content')).toHaveAttribute('data-navigation-session', 'preserved');
        await sidebar.filter({ hasText: 'Saffron project chat' }).first().click();
        await expect(input).toHaveText('Preserve this unsent navigation draft.');
        expect(await page.evaluate(() => (window as unknown as { __navigationSession?: string }).__navigationSession)).toBe('preserved');
        await expect(page.getByRole('status').filter({ hasText: /Opening (chat|document)/ })).toHaveCount(0);
    }
    expect(navigations).toEqual([]);
    const path = info.outputPath('sidebar-navigation-preserved.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach('sidebar-navigation-preserved', { path, contentType: 'image/png' });
    // Explicit deep-link reloads must render the shell without trying to read
    // browser-only storage on the server.
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
    expect(serverRenderErrors).toEqual([]);
    await sidebar.filter({ hasText: 'Workspace evidence' }).first().click();
    await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText('saffron');
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText('saffron');
    expect(serverRenderErrors).toEqual([]);
});

for (const theme of ['blank', 'retro', 'cyberpunk']) for (const mode of ['light', 'dark']) test(`virtual sidebar rows appear immediately and reuse time labels while scrolling (${theme} ${mode})`, async ({ context, page }, info) => {
    await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1'
        ? route.continue() : route.abort('blockedbyclient'));
    await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
    await context.addCookies([{ name: 'or3_active_theme', value: theme, domain: '127.0.0.1', path: '/' }]);
    await page.addInitScript(({ theme, mode }) => { localStorage.setItem('activeTheme', theme); localStorage.setItem('theme', mode); }, { theme, mode });
    await page.goto(`${chatPage}?workspace=1`);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.locator('#nav-scroll-area')).toBeVisible({ timeout: 30_000 });
    await page.evaluate(async () => {
        const name = (await indexedDB.databases()).find(entry => entry.name?.startsWith('or3-db'))?.name;
        if (!name) throw new Error('Missing fixture database');
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(name);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        try {
            await new Promise<void>((resolve, reject) => {
                const transaction = db.transaction('current_threads', 'readwrite');
                for (let index = 0; index < 40; index++) transaction.objectStore('current_threads').put({
                    id: `scroll-time-${index}`, title: `Scroll time ${index}`, status: 'ready',
                    deleted: false, pinned: false, forked: false, clock: 1,
                    created_at: Math.floor(Date.now() / 1000) - index,
                    updated_at: Math.floor(Date.now() / 1000) - index,
                });
                transaction.oncomplete = () => resolve();
                transaction.onabort = () => reject(transaction.error);
            });
        } finally { db.close(); }
    });
    // The fixture seeds data; exercise the real route so Home cannot replace
    // the fixture's entire PageShell during the first menu interaction.
    await page.goto('/chat');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect.poll(() => page.locator('html').evaluate(element => element.classList.contains('dark'))).toBe(mode === 'dark');
    for (const surface of ['Home', 'Chats']) {
        if (surface === 'Chats') await page.getByRole('button', { name: 'Chats', exact: true }).click();
        const scroller = page.locator('.sidebar-scroll');
        const first = scroller.locator('.unified-sb-item').filter({ has: page.getByRole('button', { name: 'Open Scroll time 0', exact: true }) });
        await expect(first).toHaveCSS('opacity', '1');
        // First activation replaces the lightweight trigger with Reka's trigger.
        // Keyboard opening, Escape restoration, and outside-click focus must
        // behave the same before and after that first activation.
        const actions = first.getByRole('button', { name: 'Actions for Scroll time 0', exact: true });
        const rename = page.getByRole('button', { name: 'Rename', exact: true });
        await actions.focus();
        await page.keyboard.press('Enter');
        await expect(rename).toBeVisible();
        await expect(actions).toHaveAttribute('aria-expanded', 'true');
        await page.keyboard.press('Escape');
        await expect(rename).toBeHidden();
        await expect(actions).toBeFocused();
        await page.keyboard.press('Space');
        await expect(rename).toBeVisible();
        const input = page.getByRole('textbox', { name: 'Message input' });
        await input.click();
        await expect(rename).toBeHidden();
        await expect(input).toBeFocused();
        // Wait for measured row heights to settle before starting observations.
        await page.waitForTimeout(300);
        await scroller.evaluate(element => {
            const original = Date.prototype.toLocaleTimeString;
            const intlFormat = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format')!;
            let formats = 0;
            const mountedOpacities: number[] = [];
            Date.prototype.toLocaleTimeString = function (...args) { formats++; return original.apply(this, args); };
            // Batch formatters use Intl directly, bypassing Date's locale methods.
            Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', {
                ...intlFormat,
                get(this: Intl.DateTimeFormat) {
                    const format = intlFormat.get!.call(this) as Intl.DateTimeFormat['format'];
                    return (value?: Date | number) => { formats++; return format(value); };
                },
            });
            const observer = new MutationObserver(records => {
                for (const record of records) for (const node of record.addedNodes) {
                    if (!(node instanceof Element)) continue;
                    const rows = [...(node.matches('.unified-sb-item') ? [node] : []), ...node.querySelectorAll('.unified-sb-item')];
                    mountedOpacities.push(...rows.map(row => Number(getComputedStyle(row).opacity)));
                }
            });
            observer.observe(element, { childList: true, subtree: true });
            Object.assign(window, { __finishSidebarObservation: () => {
                observer.disconnect(); Date.prototype.toLocaleTimeString = original;
                Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', intlFormat);
                return { formats, mountedOpacities };
            } });
        });
        const box = (await scroller.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        // Newly measured rows can extend the estimated track after a gesture.
        // Continue native wheel input until the actual end, with a fixed bound.
        for (let gesture = 0; gesture < 4; gesture++) {
            await page.mouse.wheel(0, 4000);
            await page.waitForTimeout(100);
            if (await scroller.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop < 2)) break;
        }
        await expect(scroller.getByRole('button', { name: 'Open Scroll time 39', exact: true })).toBeInViewport();
        await page.mouse.wheel(0, -4000);
        await expect(first).toBeInViewport();
        const receipt = await page.evaluate(() => (window as unknown as {
            __finishSidebarObservation: () => { formats: number; mountedOpacities: number[] };
        }).__finishSidebarObservation());
        await info.attach(`sidebar-${surface.toLowerCase()}-recycling`, { contentType: 'application/json', body: JSON.stringify(receipt) });
        expect(receipt.mountedOpacities.length).toBeGreaterThan(0);
        expect(receipt.mountedOpacities.every(opacity => opacity === 1)).toBe(true);
        expect(receipt.formats).toBe(0);

        // Suppressing recycled-row entry fades must preserve intentional exits.
        await scroller.evaluate(element => {
            Object.assign(window, { __sidebarExitAnimation: '' });
            element.addEventListener('animationstart', event => {
                Object.assign(window, { __sidebarExitAnimation: (event as AnimationEvent).animationName });
            }, { once: true });
        });
        await scroller.getByRole('button', { name: 'Today', exact: true }).click();
        await expect(first).toHaveCount(0);
        expect(await page.evaluate(() => (window as unknown as { __sidebarExitAnimation: string }).__sidebarExitAnimation)).toBe('or3-row-away');
        await scroller.getByRole('button', { name: 'Today', exact: true }).click();
        await expect(first).toHaveCSS('opacity', '1');
    }
});

test('an unsent draft and its attachment survive a reload and stay with their workspace', { tag: '@workspace-recovery' }, async ({ context, page }, info) => {
    test.setTimeout(120_000);
    await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1'
        ? route.continue() : route.abort('blockedbyclient'));
    await page.route('**openrouter.ai/**', route => route.abort());
    await page.addInitScript(() => {
        const traceKey = 'or3:e2e:recovery-draft-trace'; const set = Storage.prototype.setItem;
        const pageId = crypto.randomUUID();
        const record = (op: string, value: unknown) => {
            try {
                const trace = JSON.parse(localStorage.getItem(traceKey) ?? '[]') as unknown[];
                trace.push({ op, value, pageId, at: Date.now(), editorText: (document.querySelector('[aria-label="Message input"]') as HTMLElement | null)?.innerText ?? null });
                set.call(localStorage, traceKey, JSON.stringify(trace.slice(-120)));
            } catch { /* Observation must not affect persistence. */ }
        };
        Storage.prototype.setItem = function (key, value) {
            const result = set.call(this, key, value);
            try {
                if (key.startsWith('or3:tab-draft-journal:') || key.startsWith('or3:workspace-tabs:v1:')) record('storage-set', { key, value: JSON.parse(value) });
            } catch { /* Keep native storage behavior when a value is not JSON. */ }
            return result;
        };
        const put = IDBObjectStore.prototype.put; const remove = IDBObjectStore.prototype.delete;
        IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
            if (this.name === 'current_workspace_tab_drafts') record('draft-put-attempt', args[0]);
            return put.apply(this, args);
        };
        IDBObjectStore.prototype.delete = function (...args: Parameters<typeof remove>) {
            if (this.name === 'current_workspace_tab_drafts') record('draft-delete-attempt', args[0]);
            return remove.apply(this, args);
        };
        window.addEventListener('beforeunload', () => record('beforeunload', null), { capture: true });
        window.addEventListener('pagehide', () => record('pagehide', null));
    });
    const savedDrafts = () => page.evaluate(async () => {
        const saved: Array<{ text: string; hashes: string[]; account: string }> = [];
        for (const { name } of await indexedDB.databases()) {
            if (!name) continue;
            const db = await new Promise<IDBDatabase>(resolve => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); });
            if (db.objectStoreNames.contains('current_workspace_tab_drafts')) {
                const rows = await new Promise<Array<{ account_key: string; draft: { text: string; attachments: Array<{ hash: string }> } }>>(resolve => {
                    const request = db.transaction('current_workspace_tab_drafts', 'readonly').objectStore('current_workspace_tab_drafts').getAll();
                    request.onsuccess = () => resolve(request.result);
                });
                for (const row of rows) saved.push({ text: row.draft.text, hashes: row.draft.attachments.map(item => item.hash), account: row.account_key });
            }
            db.close();
        }
        return saved;
    });
    const html = await (await page.goto('/chat'))!.text();
    expect(html, 'The composer must exist in SSR markup before hydration').toMatch(/<[^>]+\sdata-chat-input(?:[\s=>])/);
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60_000 });
    await input.fill('Draft that must survive a reload');
    await expect(page.getByRole('button', { name: 'Dismiss welcome', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Dismiss welcome', exact: true }).click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
    await (await chooser).setFiles(fixturePng);
    await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
    // Saved shortly after the last edit, with the attachment as a file reference.
    await expect.poll(async () => (await savedDrafts()).map(row => [row.text, row.hashes.length])).toEqual([['Draft that must survive a reload', 1]]);

    await page.reload();
    await expect(input).toHaveText('Draft that must survive a reload', { timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
    await expect(page.getByTestId('draft-saved-versions')).toHaveCount(0);
    await info.attach('draft-after-reload', { contentType: 'application/json', body: JSON.stringify(await savedDrafts()) });

    // A reload straight after a keystroke, inside the capture debounce, must not lose it.
    await input.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' plus the last words');
    await page.reload();
    try {
        await expect(input).toHaveText('Draft that must survive a reload plus the last words', { timeout: 30_000 });
    } finally {
        const receipt = { savedDrafts: await savedDrafts(), liveText: await input.innerText(),
            storage: await page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([key]) => key === 'or3:e2e:recovery-draft-trace' || key.startsWith('or3:workspace-tabs:v1:') || key.startsWith('or3:tab-draft-journal:')))) };
        await writeFile(info.outputPath('last-keystroke-reload-receipt.json'), JSON.stringify(receipt, null, 2));
    }

    // Clearing the composer removes the saved copy rather than leaving a stale draft.
    await page.getByRole('button', { name: 'Remove image', exact: true }).click();
    await input.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    await expect(input).toHaveText('');
    await expect.poll(async () => (await savedDrafts()).length).toBe(0);
    await page.reload();
    await expect(input).toBeVisible({ timeout: 30_000 });
    await expect(input).toHaveText('');
    await expect(page.getByTestId('draft-saved-versions')).toHaveCount(0);
    const screenshotPath = info.outputPath('quiet-composer-after-recovery.png');
    await page.locator('[data-chat-input]').screenshot({ path: screenshotPath, animations: 'disabled' });
    await info.attach('quiet-composer-after-recovery', { path: screenshotPath, contentType: 'image/png' });
});

test('an unreadable saved tab layout is kept aside, can be downloaded or discarded, and the workspace stays usable', async ({ page, context }) => {
    test.setTimeout(120_000);
    await page.route('**openrouter.ai/**', route => route.abort());
    await page.goto('/chat');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60_000 });
    const layoutKey = () => page.evaluate(() => Object.keys(localStorage).find(key => /^or3:workspace-tabs:v1:[^:]+:[^:]+$/.test(key)) ?? '');
    await expect.poll(layoutKey).not.toBe('');
    const key = await layoutKey();

    // The next load finds a truncated layout where the saved one used to be.
    const unreadable = '{"schemaVersion":1,"tabs":[{"id":"tab-1","resource":';
    await context.addInitScript(([storageKey, value]) => {
        if (sessionStorage.getItem('or3-test-layout-seeded')) return;
        sessionStorage.setItem('or3-test-layout-seeded', '1');
        localStorage.setItem(storageKey!, value!);
    }, [key, unreadable]);
    await page.reload();

    const toast = page.getByText('Saved tab layout was unreadable', { exact: true });
    await expect(toast).toBeVisible({ timeout: 30_000 });
    await expect(input).toBeVisible();
    // The original was copied aside before anything could replace it.
    expect(await page.evaluate(storageKey => localStorage.getItem(`${storageKey}:corrupt`), key)).toBe(unreadable);

    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Download original' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('or3-tab-layout-backup.txt');
    expect(await (await import('node:fs/promises')).readFile(await download.path(), 'utf8')).toBe(unreadable);
    // Choosing an action closes the notice; the copy stays until it is discarded.
    await expect(toast).toHaveCount(0);
    expect(await page.evaluate(storageKey => localStorage.getItem(`${storageKey}:corrupt`), key)).toBe(unreadable);

    // A second unreadable layout is reported again, and this time the user discards the copy.
    await expect.poll(() => page.evaluate(storageKey => {
        try { return JSON.parse(localStorage.getItem(storageKey) ?? '').schemaVersion; } catch { return null; }
    }, key)).toBe(1);
    await page.evaluate(([storageKey, value]) => localStorage.setItem(storageKey!, value!), [key, unreadable]);
    await page.reload();
    await expect(toast).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Discard original' }).click();
    await expect(toast).toHaveCount(0);
    expect(await page.evaluate(storageKey => localStorage.getItem(`${storageKey}:corrupt`), key)).toBeNull();

    // A fresh layout replaces the unreadable one, and the composer still works.
    await expect(input).toBeVisible();
    await input.fill('Still usable');
    await expect(input).toHaveText('Still usable');
    await expect.poll(() => page.evaluate(storageKey => {
        try { return JSON.parse(localStorage.getItem(storageKey) ?? '').schemaVersion; } catch { return null; }
    }, key)).toBe(1);
});

test('compaction chat memory lives under system prompt in settings, with working version history', async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.route('**openrouter.ai/**', route => route.abort());
    await page.goto(`${chatPage}?compaction=1&presentation=1&native=1`);
    await settledCompactionSummaryId(page, 60_000);
    await expect(page.locator('[data-compaction-card]')).toBeVisible();
    await expect(page.locator('[data-chat-input] [data-context-actions]')).toHaveCount(0);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const memory = page.getByRole('region', { name: 'Conversation memory', exact: true });
    await expect(memory).toBeVisible();
    await memory.getByRole('button', { name: /^Conversation memory/ }).click();
    await expect(memory.getByRole('button', { name: 'Summarize', exact: true })).toBeVisible();
    await expect(memory.getByRole('button', { name: 'Chat memory details' })).toHaveCount(0);
    await expect(memory).not.toContainText('auto-compaction off');
    await expect(memory.getByRole('meter', { name: 'Estimated context used' })).toBeVisible();
    const automatic = memory.getByRole('switch', { name: 'Summarize automatically' });
    await expect(automatic).not.toBeChecked(); await automatic.click(); await expect(automatic).toBeChecked();
    const before = await settledCompactionSummaryId(page);
    await page.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    const draft = 'Budget context. '.repeat(12000);
    await page.getByRole('textbox', { name: 'Message input' }).fill(draft);
    await expect.poll(async () => {
        const id = await compactionSummaryId(page);
        return id !== null && id !== before;
    }, { timeout: 30_000 }).toBe(true);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveText(draft.trim());
    const attempts = await page.evaluate(() => JSON.parse(localStorage.getItem('or3:e2e:compaction-requests') ?? '[]').length);
    // The fixture reopens the same persisted source; re-entering the same draft still exceeds 80%.
    await page.reload();
    await expect.poll(() => compactionSummaryId(page), { timeout: COMPACTION_NAVIGATION_TIMEOUT }).toBe(before);
    await page.getByRole('textbox', { name: 'Message input' }).fill(draft);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    if (await memory.getByRole('button', { name: /^Conversation memory/ }).getAttribute('aria-expanded') === 'false') await memory.getByRole('button', { name: /^Conversation memory/ }).click();
    await expect(automatic).toBeChecked();
    await expect(memory.locator('[data-context-indicator]')).toHaveAttribute('aria-busy', 'false');
    expect(Number(await memory.getByRole('meter').getAttribute('aria-valuenow'))).toBeGreaterThanOrEqual(80);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('or3:e2e:compaction-requests') ?? '[]').length)).toBe(attempts);
    await info.attach('automatic-compaction-reload', { contentType: 'application/json', body: JSON.stringify({ attempts, assertions: ['unchanged source reopened', 'same draft re-entered above 80%', 'no repeated inference'] }) });
    await expect.poll(async () => memory.evaluate(element => { const card = element.getBoundingClientRect(); const toggle = element.querySelector('[role="switch"]')!.getBoundingClientRect(); return toggle.bottom <= card.bottom; })).toBe(true);
    const shot = info.outputPath('chat-memory-settings.png'); await page.screenshot({ path: shot, animations: 'disabled' });
    await info.attach('chat-memory-settings', { path: shot, contentType: 'image/png' });
    await memory.getByRole('button', { name: 'Version history', exact: true }).click();
    await page.getByRole('button', { name: /Original conversation/ }).click();
    await expect(page.getByRole('tab', { selected: true })).toHaveText('Launch checklist');
    await expect.poll(() => revealFirstMessage(page)).toBe(true);
    await expect(visibleMessageList(page).locator('[data-compaction-card]')).toHaveCount(0);
});
test('auto-compaction threshold slider follows the toggle and persists 10 percent steps', async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.route('**openrouter.ai/**', route => route.abort());
    await page.goto(`${chatPage}?compaction=1&meter=1`);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 60_000 });
    const openSettings = async () => {
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('button', { name: /^Conversation memory/ }).click();
    };
    await openSettings();
    const memory = page.getByRole('region', { name: 'Conversation memory', exact: true });
    const automatic = memory.getByRole('switch', { name: 'Summarize automatically' });
    const slider = memory.getByRole('slider', { name: 'Summarize when memory reaches' });
    await expect(slider).toHaveCount(0);
    await automatic.click();
    await expect(slider).toHaveAttribute('aria-valuenow', '80');
    await expect(slider).toHaveAttribute('aria-valuemin', '10');
    await expect(slider).toHaveAttribute('aria-valuemax', '100');
    await slider.focus(); await slider.press('ArrowRight');
    await expect(slider).toHaveAttribute('aria-valuenow', '90');
    await expect(slider).toHaveAttribute('aria-valuetext', '90% context usage');
    await expect(automatic).toBeEnabled();
    await automatic.click(); await expect(slider).toHaveCount(0);
    await expect(automatic).toBeEnabled();
    await automatic.click(); await expect(slider).toHaveAttribute('aria-valuenow', '90');
    await expect(automatic).toBeEnabled();
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 60_000 });
    await openSettings();
    await expect(automatic).toBeChecked();
    await expect(slider).toHaveAttribute('aria-valuenow', '90');
    await slider.focus(); await slider.press('ArrowLeft');
    await expect(slider).toHaveAttribute('aria-valuenow', '80');
    const shot = info.outputPath('auto-compaction-threshold.png');
    await page.screenshot({ path: shot, animations: 'disabled' });
    await info.attach('auto-compaction-threshold', { path: shot, contentType: 'image/png' });
});

test('compaction composer meter updates configuration, media and accessible warning thresholds', async ({ page }, info) => {
    test.setTimeout(120_000);
    const injectionWarnings: string[] = [];
    page.on('console', message => {
        if (message.text().includes('[Vue warn]')) injectionWarnings.push(message.text());
    });
    await page.route('**openrouter.ai/**', (route) => route.abort());
    await page.goto(`${chatPage}?compaction=1&meter=1`);
    const input = page.getByRole('textbox', { name: 'Message input' }); await expect(input).toBeVisible({ timeout: 60_000 });
    const memory = page.getByRole('region', { name: 'Conversation memory', exact: true });
    const indicator = memory.locator('[data-context-indicator]'); const meter = indicator.getByRole('meter', { name: 'Estimated context used' });
    const settle = async () => { if (!await memory.isVisible()) await page.getByRole('button', { name: 'Settings', exact: true }).click(); if (await memory.getByRole('button', { name: /^Conversation memory/ }).getAttribute('aria-expanded') === 'false') await memory.getByRole('button', { name: /^Conversation memory/ }).click(); await expect(indicator).toHaveAttribute('aria-busy', 'false'); await expect(meter).toBeVisible(); };
    const closeSettings = async () => { if (await memory.isVisible()) { await page.getByRole('button', { name: 'Close chat settings', exact: true }).click(); await expect(memory).not.toBeVisible(); } };
    const outside = async (action: () => Promise<unknown>) => { await closeSettings(); await action(); await settle(); };
    const percent = async () => Number(await meter.getAttribute('aria-valuenow'));
    await settle(); const initial = await percent();
    await outside(() => page.getByTestId('fixture-meter-maximum').click()); await expect.poll(percent).toBeGreaterThan(initial);
    const threshold = async (target: number) => {
        let low = 0; let high = 20_000;
        for (let count = 0; count < 15; count++) {
            const mid = Math.floor((low + high) / 2); await outside(() => input.fill('Budget context. '.repeat(mid)));
            const value = await percent(); if (value === target) return;
            if (value < target) low = mid + 1; else high = mid - 1;
        }
        throw new Error(`Could not reach the observable ${target}% threshold`);
    };
    const colors: Record<string, string> = {};
    for (const target of [69, 70, 89, 90]) {
        await threshold(target); await expect(meter).toHaveAttribute('aria-valuetext', new RegExp(`^${target}% estimated input; [\\d,]+ reply tokens available$`));
        const actual = await meter.evaluate((element) => getComputedStyle(element.firstElementChild!).backgroundColor); colors[target] = actual;
        if (target === 70 || target === 90) {
            const token = target === 70 ? '--ui-warning' : '--ui-error';
            const expected = await page.evaluate((token) => { const swatch = document.createElement('div'); swatch.style.backgroundColor = `var(${token})`; document.body.append(swatch); const color = getComputedStyle(swatch).backgroundColor; swatch.remove(); return color; }, token);
            expect(actual).toBe(expected);
        }
    }
    expect(colors[69]).not.toBe(colors[70]); expect(colors[70]).toBe(colors[89]); expect(colors[89]).not.toBe(colors[90]);
    await outside(() => input.fill('Short draft after the threshold checks.'));
    const beforePrompt = await percent();
    await page.getByRole('button', { name: 'System prompt for this chat', exact: true }).click();
    await page.getByRole('button', { name: /^Meter selected prompt/ }).click();
    await page.getByRole('button', { name: 'Switch to Meter selected prompt', exact: true }).click();
    await expect(memory).toBeVisible();
    await closeSettings();
    await settle(); expect(await percent()).toBeGreaterThan(beforePrompt);
    const beforeTool = await percent(); await outside(() => page.getByTestId('fixture-meter-tool').click()); await expect.poll(percent).toBeGreaterThan(beforeTool);
    await outside(() => page.getByTestId('fixture-meter-tool').click()); await expect.poll(percent).toBe(beforeTool);
    const beforeImage = await percent(); await closeSettings();
    const chooser = page.waitForEvent('filechooser'); await page.getByRole('button', { name: 'Add attachments', exact: true }).click(); await (await chooser).setFiles(fixturePng);
    await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
    await settle(); await expect.poll(percent).toBeGreaterThan(beforeImage); await expect(meter).not.toHaveAttribute('aria-valuetext', /attachment cost unknown/);
    await outside(() => page.getByRole('button', { name: 'Remove image', exact: true }).click()); await expect.poll(percent).toBe(beforeImage);
    await outside(() => page.getByTestId('fixture-meter-full-window').click());
    await outside(() => input.fill('Budget context. '.repeat(3000)));
    await expect.poll(percent).toBeGreaterThan(10); const originalModel = await percent();
    await page.getByRole('button', { name: 'Current model', exact: true }).click({ timeout: 5000 });
    await page.getByRole('button', { name: /^Larger meter model/ }).click();
    await page.getByRole('button', { name: 'Switch to Larger meter model', exact: true }).click();
    await expect(memory).toBeVisible();
    await settle(); await expect.poll(percent).toBeLessThan(originalModel);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('or3:e2e:compaction-requests') ?? '[]'))).toEqual([]);
    await info.attach('composer-meter-receipt', { contentType: 'application/json', body: JSON.stringify({ colors, assertions: ['69/70/89/90 computed theme colors', 'reply aria text', 'optional maximum', 'prompt', 'tool schema', 'add/remove image', 'larger model', 'zero inference'] }) });
    expect(injectionWarnings).toEqual([]);
    const screenshot = info.outputPath('composer-meter.png'); await page.screenshot({ path: screenshot, animations: 'disabled' }); await info.attach('composer-meter', { path: screenshot, contentType: 'image/png' });
});
test('compaction media meter estimates inherited historical image cost without a current attachment', async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.route('**openrouter.ai/**', (route) => route.abort());
    await page.goto(`${chatPage}?compaction=1&media=1`);
    const input = page.getByRole('textbox', { name: 'Message input' }); await expect(input).toBeVisible({ timeout: 60_000 });
    await input.fill('Text-only new draft');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('region', { name: 'Conversation memory' }).getByRole('button', { name: /^Conversation memory/ }).click();
    const meter = page.getByRole('region', { name: 'Conversation memory' }).getByRole('meter');
    await expect(meter).toHaveAttribute('aria-valuetext', /reply tokens available/);
    await expect(meter).not.toHaveAttribute('aria-valuetext', /attachment cost unknown/);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('or3:e2e:compaction-requests') ?? '[]'))).toEqual([]);
    await info.attach('historical-media-meter', { contentType: 'application/json', body: JSON.stringify({
        source: process.env.OR3_CONTEXT_SOURCE_SHA, assertions: ['reference ancestor image estimated', 'text-only current draft', 'no unknown image cost', 'no inference'] }) });
});
test('PageShell compaction families retain keyboard expansion and child-only search across sidebar consumers', async ({ page }, info) => {
    test.setTimeout(120_000);
    await routeModels(page, [{ id: 'scripted-no-tools', name: 'Scripted model without tools', context_length: 32768, supported_parameters: [], architecture: { input_modalities: ['text'], output_modalities: ['text'] } }]);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.route('**openrouter.ai/**', (route) => route.abort());
    await page.goto(`${chatPage}?compaction=1&presentation=1&native=1`);
    await settledCompactionSummaryId(page, 60_000);
    const messages = visibleMessageList(page);
    const card = messages.locator('[data-compaction-card]');
    await expect(card).toBeVisible();
    const root = await page.evaluate(() => localStorage.getItem('or3:e2e:compaction-source'));
    const header = page.locator(`[data-thread-family="${root}"][data-family-kind="group-header"]`);
    const members = page.locator(`[data-thread-family="${root}"][data-family-kind="thread-member"]`);
    const toggle = header.getByRole('button', { name: /^(Expand|Collapse) / });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false'); await toggle.focus(); await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true'); await expect(members).toHaveCount(4); await expect(toggle).toBeFocused();
    await expect(members.getByText('Latest compacted version', { exact: true })).toBeVisible();
    await expect(members.getByText('Original conversation', { exact: true })).toBeVisible();
    await expect(members.locator('[data-family-timeline-dot]')).toHaveCount(4);
    const earlierMember = members.filter({ hasText: 'Earlier compacted version' });
    await earlierMember.locator('.unified-sb-item').click();
    await expect(earlierMember.locator('.unified-sb-item')).toHaveClass(/unified-sb-item-active/);
    await expect(header.locator('.unified-sb-item')).toHaveClass(/unified-sb-item-active/);
    await toggle.click(); await expect(members).toHaveCount(0);
    await expect(header.locator('.unified-sb-item')).toHaveClass(/unified-sb-item-active/);
    await toggle.click(); await expect(members).toHaveCount(4);
    await members.filter({ hasText: 'Latest compacted version' }).locator('.unified-sb-item').click();
    await page.reload(); await expect(toggle).toHaveAttribute('aria-expanded', 'true'); await expect(members).toHaveCount(4);
    await page.getByRole('button', { name: 'Chats', exact: true }).click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true'); await expect(members).toHaveCount(4);
    await toggle.click(); await expect(toggle).toHaveAttribute('aria-expanded', 'false'); await expect(members).toHaveCount(0);
    const search = page.getByRole('textbox', { name: 'Filter sidebar by title', exact: true });
    await search.fill('alternative');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true'); await expect(toggle).toBeDisabled(); await expect(members).toHaveCount(1);
    await expect(members).toContainText('Branch'); await expect(members).toContainText('Launch checklist · alternative');
    await search.fill(''); await expect(toggle).toHaveAttribute('aria-expanded', 'false'); await expect(members).toHaveCount(0);
    await page.getByRole('button', { name: 'Home', exact: true }).filter({ hasText: 'Home' }).click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.focus(); await page.keyboard.press('Space'); await expect(members).toHaveCount(4);
    await info.attach('family-ui-assertions', { contentType: 'application/json', body: JSON.stringify({
        source: process.env.OR3_CONTEXT_SOURCE_SHA, root, consumers: ['SidebarHomePage', 'SidebarTimeGroupedList'],
        assertions: ['Enter and Space', 'four flat members', 'workspace KV reload', 'child-only match', 'search leaves saved expansion unchanged'] }) });
    const screenshot = info.outputPath('family-keyboard-reload.png'); await page.screenshot({ path: screenshot, animations: 'disabled' });
    await info.attach('family-keyboard-reload', { path: screenshot, contentType: 'image/png' });
    const input = page.getByRole('textbox', { name: 'Message input' }); await input.fill('Preserve this unsent native compaction draft.');
    const memory = page.getByRole('region', { name: 'Conversation memory', exact: true });
    const compact = memory.getByRole('button', { name: 'Summarize', exact: true });
    const progress = memory.getByRole('status').filter({ hasText: 'Summarizing…' });
    const summaryRow = messages.locator('[data-msg-id]').filter({ has: page.locator('[data-compaction-card]') });
    const originalSummaryId = await settledCompactionSummaryId(page);
    const selectVariant = async (name: string) => {
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('button', { name: 'Model variant', exact: true }).click();
        await page.getByRole('option', { name: new RegExp(`^${name}`) }).click();
        await page.getByRole('button', { name: 'Close chat settings', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Close chat settings', exact: true })).toHaveCount(0);
    };
    await selectVariant('Nitro');
    await page.getByTestId('fixture-hold-summary').check();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await compact.click();
    await expect(progress).toBeVisible();
    await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(progress).toHaveCount(0, { timeout: 5000 });
    await page.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    await expect.poll(() => compactionSummaryId(page), { timeout: COMPACTION_NAVIGATION_TIMEOUT }).toBe(originalSummaryId);
    await expect(input).toHaveText('Preserve this unsent native compaction draft.');
    await selectVariant('Floor');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await compact.click();
    await expect(progress).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(progress).toHaveCount(0);
    await page.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    await expect.poll(() => compactionSummaryId(page), { timeout: COMPACTION_NAVIGATION_TIMEOUT }).toBe(originalSummaryId);
    await expect(input).toHaveText('Preserve this unsent native compaction draft.');
    await page.getByTestId('fixture-hold-summary').uncheck();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await compact.click();
    await expect.poll(async () => {
        const id = await compactionSummaryId(page);
        return id !== null && id !== originalSummaryId;
    }, { timeout: COMPACTION_NAVIGATION_TIMEOUT }).toBe(true);
    const childSummaryId = await settledCompactionSummaryId(page);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('or3:e2e:compaction-requests') ?? '[]').at(-1)?.model)).toBe('scripted-compaction-model:floor');
    await page.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    await page.locator('.unified-sb-item-active').getByRole('button', { name: /^Actions for / }).last().click();
    const historyCompact = page.getByRole('button', { name: 'Continue in new chat', exact: true }).filter({ hasText: 'Continue in new chat' });
    await expect(historyCompact).toBeDisabled();
    await expect(historyCompact).toHaveAttribute('title', /at least two settled/);
    await page.keyboard.press('Escape');
    await card.getByRole('button', { name: /^View original/ }).click();
    await expect.poll(() => compactionSummaryId(page), { timeout: COMPACTION_NAVIGATION_TIMEOUT }).toBe(originalSummaryId);
    await expect(input).toHaveText('Preserve this unsent native compaction draft.');
    const originalMember = members.filter({ hasText: 'Original' });
    await originalMember.locator('.unified-sb-item').click();
    await expect(summaryRow).toHaveCount(0);
    await expect(header.locator('.unified-sb-item')).toHaveClass(/unified-sb-item-active/);
    const activeScreenshot = info.outputPath('family-active-original.png');
    await page.screenshot({ path: activeScreenshot, animations: 'disabled' });
    await info.attach('family-active-original', { path: activeScreenshot, contentType: 'image/png' });
    const originalRootDraft = await input.innerText();
    await originalMember.getByRole('button', { name: /^Actions for / }).click();
    await expect(historyCompact).toBeEnabled(); await historyCompact.click();
    const historySummaryId = await settledCompactionSummaryId(page);
    await expect(summaryRow).toHaveCount(1);
    await expect(card).toBeVisible();
    await page.keyboard.press('Escape');
    await card.getByRole('button', { name: /^View original/ }).click();
    const reverseCompactions = messages.locator(`[data-msg-id="${root}-anchor"]`).getByRole('button', { name: 'Compacted · Launch checklist — compacted', exact: true });
    await expect(reverseCompactions).toHaveCount(2);
    await reverseCompactions.first().click();
    // The link resolves its target before navigating; keep its row mounted.
    await expect(messages.locator(`[data-msg-id="${root}-anchor"]`)).toHaveCount(0);
    await expect.poll(() => compactionSummaryId(page), { timeout: COMPACTION_NAVIGATION_TIMEOUT }).toBe(historySummaryId);
    const requestsBeforeManualNavigation = await page.evaluate(() => localStorage.getItem('or3:e2e:compaction-requests'));
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: /^Model catalog/ }).click();
    await page.getByRole('dialog', { name: 'Model catalog', exact: true }).locator('[data-model-id="scripted-no-tools"]').getByRole('button', { name: 'Use model', exact: true }).click();
    await card.locator('summary').click();
    await expect(card.getByText(/The AI cannot look up earlier messages with the current settings/)).toBeVisible();
    await card.getByRole('button', { name: /^View original/ }).click();
    await expect(reverseCompactions).toHaveCount(2);
    await expect(input).toHaveText(originalRootDraft);
    expect(await page.evaluate(() => localStorage.getItem('or3:e2e:compaction-requests'))).toBe(requestsBeforeManualNavigation);
    const latestSummary = await page.evaluate(async (root) => {
        for (const { name } of await indexedDB.databases()) {
            if (!name) continue;
            const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
            if (!db.objectStoreNames.contains('current_threads')) { db.close(); continue; }
            const request = db.transaction('current_threads', 'readonly').objectStore('current_threads').getAll();
            const rows = await new Promise<Array<{ id: string; root_thread_id?: string; branch_mode?: string; created_at: number; summary_message_id?: string }>>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); db.close();
            const compacted = rows.filter((row) => row.root_thread_id === root && row.branch_mode === 'compacted');
            if (compacted.length) return compacted.sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))[0]!.summary_message_id;
        }
        throw new Error('The fixture has no saved compaction');
    }, root);
    await page.getByTestId('fixture-root-activity').click();
    for (const reload of [false, true]) {
        if (reload) await page.reload();
        await expect(header).toBeVisible(); await header.locator('.unified-sb-item').click(); await expect(summaryRow).toHaveCount(0);
        await header.getByRole('button', { name: /^Actions for / }).click(); await page.getByRole('button', { name: 'Go to latest compaction', exact: true }).click();
        await expect.poll(() => compactionSummaryId(page), { timeout: COMPACTION_NAVIGATION_TIMEOUT }).toBe(latestSummary);
        await search.fill('Launch checklist'); await expect(header).toBeVisible();
        await header.locator('.unified-sb-item').click(); await expect(summaryRow).toHaveCount(0);
        await header.getByRole('button', { name: /^Actions for / }).click(); await page.getByRole('button', { name: 'Go to latest compaction', exact: true }).click();
        await expect.poll(() => compactionSummaryId(page), { timeout: COMPACTION_NAVIGATION_TIMEOUT }).toBe(latestSummary); await search.fill('');
    }
    await info.attach('native-composer-compaction-assertions', { contentType: 'application/json', body: JSON.stringify({
        source: process.env.OR3_CONTEXT_SOURCE_SHA, originalSummaryId, childSummaryId, latestSummary, assertions: ['native registry action', 'progress/model/Cancel', 'new child opened', 'short child history action disabled with reason', 'registered history-menu action', 'no-tool model manual navigation without inference', 'latest activity differs from newest compaction under filter/reload', 'draft retained'] }) });
});

test('compaction lossy confirmation shows its estimate and preserves full saved history', async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.route('**openrouter.ai/**', (route) => route.abort());
    await page.goto(`${chatPage}?compaction=1&lossy=1`);
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 60_000 });
    const read = () => page.evaluate(async () => {
        const root = localStorage.getItem('or3:e2e:compaction-source');
        for (const { name } of await indexedDB.databases()) {
            if (!name) continue;
            const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
            if (!db.objectStoreNames.contains('current_messages')) { db.close(); continue; }
            const request = db.transaction('current_messages', 'readonly').objectStore('current_messages').getAll();
            const rows = await new Promise<Array<{ id: string; thread_id: string; role: string; data: Record<string, unknown> }>>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
            db.close(); const selected = rows.filter((row) => row.thread_id === root);
            if (selected.length) return { rows: selected, requests: JSON.parse(localStorage.getItem('or3:e2e:compaction-requests') ?? '[]') };
        }
        return { rows: [], requests: [] };
    });
    const before = await read(); expect(before.rows.length).toBe(5);
    await input.fill('journey:lossy'); await page.getByRole('button', { name: 'Send message', exact: true }).click();
    const inspect = page.getByRole('button', { name: 'Review messages to leave out', exact: true }); await expect(inspect).toBeVisible();
    expect(await read()).toEqual(before); await expect(input).toHaveText('journey:lossy');
    await inspect.click();
    const confirm = page.getByRole('button', { name: 'Send with these omissions', exact: true }); await expect(confirm).toBeVisible();
    await expect(page.getByText(/Estimated memory use after leaving out messages/)).toBeVisible();
    await expect(page.getByText('The original history stays saved. This request excludes only the entries below.')).toBeVisible();
    await expect(page.getByRole('list', { name: 'Messages omitted from this request' })).toBeVisible();
    expect(await read()).toEqual(before);
    await input.fill('journey:lossy edited'); await expect(confirm).toHaveCount(0);
    await page.getByRole('button', { name: 'Send message', exact: true }).click(); await expect(inspect).toBeVisible(); await inspect.click(); await expect(confirm).toBeVisible();
    const chooser = page.waitForEvent('filechooser'); await page.getByRole('button', { name: 'Add attachments', exact: true }).click(); await (await chooser).setFiles(fixturePng);
    await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible(); await expect(confirm).toHaveCount(0); expect(await read()).toEqual(before);
    await page.getByRole('button', { name: 'Remove image', exact: true }).click();
    await page.getByRole('button', { name: 'Send message', exact: true }).click(); await expect(inspect).toBeVisible(); await inspect.click(); await expect(confirm).toBeVisible();
    await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Model variant', exact: true }).click();
    await page.getByRole('option', { name: /^Floor/ }).click(); await page.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    await expect(confirm).toHaveCount(0); expect(await read()).toEqual(before);
    await page.getByRole('button', { name: 'Send message', exact: true }).click(); await expect(inspect).toBeVisible();
    await inspect.click(); await expect(confirm).toBeVisible(); await confirm.click();
    await expect.poll(async () => (await read()).requests.length).toBe(1);
    await expect(page.getByRole('button', { name: 'Stop generation', exact: true })).toHaveCount(0);
    await expect(input).toBeEmpty(); const after = await read();
    expect(after.rows.filter((row) => before.rows.some((original) => original.id === row.id))).toEqual(before.rows);
    expect(after.rows.filter((row) => !before.rows.some((original) => original.id === row.id) && row.role === 'user')).toHaveLength(1);
    const sentUser = after.rows.find((row) => row.role === 'user' && row.data.context_omission); expect(sentUser).toBeTruthy();
    await expect.poll(async () => (await read()).rows.find((row) => row.role === 'assistant' && row.data.turn_id === sentUser!.id)?.data.content).toBe('Hello from deterministic stream.');
    expect(JSON.stringify(after.requests[0])).toContain('journey:lossy edited');
    await input.fill('journey:next normal'); await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect(inspect).toBeVisible(); expect((await read()).requests).toHaveLength(1); await expect(input).toHaveText('journey:next normal');
    await info.attach('lossy-confirmation-assertions', { contentType: 'application/json', body: JSON.stringify({ source: process.env.OR3_CONTEXT_SOURCE_SHA,
        assertions: ['zero-write local block', 'candidate estimate', 'saved originals', 'edit invalidates decision', 'single explicit send', 'durable omission metadata', 'next send restores full history'], request: after.requests[0] }) });
});

test('compaction history and families use production scope and deletion policies', async ({ page }, info) => {
    test.setTimeout(180_000);
    await page.route('**openrouter.ai/**', (route) => route.abort());
    await page.goto(`${chatPage}?compaction=1&history=1`);
    const run = page.getByTestId('fixture-history-qualify'); await expect(run).toBeVisible({ timeout: 90_000 });
    await run.click();
    const receipt = page.getByTestId('fixture-history-receipt');
    await expect(receipt).not.toBeEmpty({ timeout: 60_000 });
    const result = JSON.parse(await receipt.innerText());
    await info.attach('history-family-assertions', { contentType: 'application/json', body: JSON.stringify({
        source: process.env.OR3_CONTEXT_SOURCE_SHA ?? 'unrecorded', ...result }) });
    expect(result.failure).toBeUndefined();
    expect(result.inherited.status).toBe('ok'); expect(result.immediate.status).toBe('ok');
    expect(result.inherited.message.reference_only).toBe(true); expect(result.immediate.message.reference_only).toBe(true);
    expect(result.inherited.message.thread_id).toBe(result.root); expect(result.immediate.message.thread_id).toBe(result.parent);
    expect(result.siblingRead.status).toBe('out_of_scope'); expect(result.unknown.status).toBe('out_of_scope');
    expect(result.laterDefault.status).toBe('out_of_scope'); expect(result.laterExpanded.message.outside_compaction_scope).toBe(true);
    expect(result.changed.message).toMatchObject({ changed_since_compaction: true, index: 37, order_key: '37:reindexed' });
    expect(result.inherited.message).toHaveProperty('index');
    expect(result.inherited.message).not.toHaveProperty('order_key');
    expect(result.changed.neighbors.every((row: { index?: number }) => typeof row.index === 'number')).toBe(true);
    expect(result.deleted.status).toBe('deleted');
    expect(result.deleted.message).toBeUndefined(); expect(result.replacement.status).toBe('superseded');
    expect(result.first.status).toBe('ok'); expect(result.first.scan_complete).toBe(false);
    expect(result.first.scanned_rows).toBeLessThanOrEqual(500); expect(result.first.fetched_rows).toBeLessThanOrEqual(500);
    expect(result.first.results.length).toBeLessThanOrEqual(20); expect(result.second.scan_complete).toBe(true);
    expect(result.repeated.results).toEqual(result.first.results);
    expect(result.emptyPartial.results).toEqual([]); expect(result.emptyPartial.scan_complete).toBe(false); expect(result.emptyPartial.next_cursor).toBeTruthy();
    expect(result.kindResults.results.map((item: { message_id: string }) => item.message_id)).toContain(`${result.root}-tool-evidence`);
    for (const lookup of [result.inherited, result.immediate, result.laterExpanded])
        expect(lookup.neighbors.every((item: { thread_id: string }) => [result.root, result.parent].includes(item.thread_id))).toBe(true);
    expect(result.tampered.status).toBe('scope_incomplete'); expect(result.differentQuery.status).toBe('scope_incomplete');
    expect(result.currentWriteContinuation.status).toBe('ok'); expect(result.ancestorWriteContinuation.status).toBe('scope_incomplete');
    expect(result.expandedPages.length).toBeGreaterThan(2);
    for (const item of result.expandedPages) {
        expect(item.status).toBe('ok'); expect(item.fetched_rows).toBeLessThanOrEqual(500);
        expect(item.scanned_rows).toBeLessThanOrEqual(500); expect(item.results.length).toBeLessThanOrEqual(20);
        expect(item.scanned_bytes).toBeLessThanOrEqual(1024 * 1024);
        expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThanOrEqual(16 * 1024);
    }
    expect(result.expandedPages.at(-1).scan_complete).toBe(true); expect(result.canceled).toBe(true);
    expect(result.missingSummary.status).toBe('scope_incomplete'); expect(result.missingCaptured.status).toBe('scope_incomplete');
    expect(result.missingAnchor.status).toBe('scope_incomplete');
    expect(result.switched.status).toBe('refused'); expect(result.switched.error).toContain('workspace'); expect(result.switched.result).toBeNull(); expect(result.switched.message).toBeUndefined();
    expect(result.crossConnectionContinuation.status).toBe('scope_incomplete');
    expect(result.filtered.items.map((item: { id: string }) => item.id)).toEqual(['qualification-family-match']);
    expect(result.filtered.items[0].family.rootId).toBe('qualification-family-root');
    expect(result.filteredMembers.members.map((item: { id: string }) => item.id)).toEqual(['qualification-family-match']);
    expect(result.latest).toBe('qualification-family-newest');
    expect(result.damaged.items.filter((item: { family: { damaged?: boolean } }) => item.family.damaged)).toHaveLength(3);
    expect(result.mixed.items.some((item: { type: string }) => item.type === 'document')).toBe(true);
    expect(result.projectMixed.items.filter((item: { type: string }) => item.type === 'document').map((item: { id: string }) => item.id)).toEqual([result.projectDocumentId]);
    expect(result.pinnedMixed.items.some((item: { type: string }) => item.type === 'document')).toBe(false);
    expect(result.descendantError).toBe('thread_has_descendants'); expect(result.hookError).toBe('thread_has_descendants');
    expect(result.hookBlockedDeletion).toBe(true); expect(result.preferenceRetained).toBe(true); expect(result.retiredPreference).toBe(true);
    expect(result.deniedRecoveryRetained).toBe(true); expect(result.softRecoveryCleared).toBe(true);
    expect(result.childRecoveriesCleared).toBe(true); expect(result.lastMemberPreferenceRetained).toBe(true);
    expect(JSON.stringify(result.survivingContext)).toContain('## Objective');
    expect(result.scale.families).toBe(500); expect(result.scale.expandedMembers).toBe(200); expect(result.scale.memberPageSize).toBe(50);
    expect(result.scale.messageReads).toBe(0); expect(result.scale.p95).toBeLessThan(500);
    expect(result.scale.memberP95).toBeLessThan(500);
});

const unexpectedDiagnostics = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page, context }) => {
    await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
    const messages: string[] = []; unexpectedDiagnostics.set(page, messages);
    await context.exposeBinding('__journeyWindowError', (_source, message: string) => { messages.push(message); });
    await context.addInitScript(() => {
        window.addEventListener('error', event => {
            if (event.message.includes('ResizeObserver loop')) {
                void (window as typeof window & { __journeyWindowError: (message: string) => Promise<void> }).__journeyWindowError(event.message);
            }
        });
    });
    page.on('pageerror', error => { if (error.message.includes('ResizeObserver loop')) messages.push(error.message); });
    page.on('console', message => { if (message.text().includes('[Vue warn]')) messages.push(message.text()); });
    page.on('console', (message) => {
        if (message.type() === 'error' && message.text().includes('[production-chat-journey]')) console.error(message.text());
    });
});

test.afterEach(async ({ page }, info) => {
    expect(unexpectedDiagnostics.get(page) ?? [], 'Unexpected Vue and resize diagnostics').toEqual([]);
    if (info.status === info.expectedStatus) return;
    const details = page.getByRole('button', { name: 'Details', exact: true });
    if (await details.isVisible().catch(() => false)) {
        await details.click();
        await info.attach('startup-error-details', { contentType: 'text/plain', body: await page.locator('body').innerText() });
    }
});

test('native context recovery retains saved identities after reload', async ({ page }, info) => {
    test.setTimeout(120_000);
    await routeModels(page, [{ id: 'context-fixture-large', name: 'context-fixture-large', context_length: 1000000, supported_parameters: ['tools'], architecture: { input_modalities: ['text'], output_modalities: ['text'] } }]);
    await page.route('**openrouter.ai/**', (route) => route.abort());
    await page.goto(`${chatPage}?context=1`);
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 45_000 });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('region', { name: 'Conversation memory' }).getByRole('button', { name: /^Conversation memory/ }).click();
    await expect(page.getByRole('region', { name: 'Conversation memory' }).getByRole('meter')).toBeVisible();
    await page.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    const readAttempt = () => page.evaluate(async () => {
        const remembered = localStorage.getItem('or3:e2e:production-chat-thread');
        for (const { name } of await indexedDB.databases()) {
            if (!name) continue;
            const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
            if (!db.objectStoreNames.contains('current_chat_request_recoveries')) { db.close(); continue; }
            const tx = db.transaction(['current_messages', 'current_chat_request_recoveries'], 'readonly');
            const all = <T>(store: string) => new Promise<T[]>((resolve, reject) => { const request = tx.objectStore(store).getAll(); request.onsuccess = () => resolve(request.result as T[]); request.onerror = () => reject(request.error); });
            const [messages, checkpoints] = await Promise.all([
                all<{ id: string; thread_id: string; role: string; pending: boolean; data: { content?: string; turn_id?: string } }>('current_messages'),
                all<{ thread_id: string; user_message_id: string; assistant_message_id: string }>('current_chat_request_recoveries'),
            ]); db.close();
            const rows = messages.filter((row) => row.thread_id === remembered);
            if (rows.length) return { rows, checkpoints: checkpoints.filter((row) => row.thread_id === remembered) };
        }
        return { rows: [], checkpoints: [] };
    });
    await input.fill('journey:context-reject');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect.poll(async () => (await readAttempt()).checkpoints.length).toBe(1);
    await expect.poll(async () => (await readAttempt()).rows.find((row) => row.role === 'assistant')?.pending).toBe(false);
    // The turn is saved even when the provider rejects it; Retry owns recovery.
    await expect(input).toHaveText('');
    const failed = await readAttempt(); expect(failed.rows.filter((row) => row.role === 'user')).toHaveLength(1);
    const savedUser = failed.rows.find((row) => row.role === 'user')!; const assistant = failed.rows.find((row) => row.role === 'assistant')!;
    expect(assistant.pending).toBe(false); expect(assistant.data.turn_id).toBe(savedUser.id);
    expect(failed.checkpoints[0]).toMatchObject({ user_message_id: savedUser.id, assistant_message_id: assistant.id });
    await page.reload(); await expect(input).toBeVisible();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: /^Model catalog/ }).click();
    await page.getByRole('dialog', { name: 'Model catalog', exact: true }).locator('[data-model-id="context-fixture-large"]').getByRole('button', { name: 'Use model', exact: true }).click();
    const retry = page.getByRole('button', { name: 'Retry message', exact: true }).last(); await expect(retry).toBeVisible(); await retry.click();
    await expect.poll(async () => (await readAttempt()).rows.find((row) => row.id === assistant.id)?.data.content).toBe('Hello from deterministic stream.');
    const recovered = await readAttempt(); expect(recovered.checkpoints).toHaveLength(0);
    expect(recovered.rows.filter((row) => row.role === 'user')).toEqual([savedUser]);
    expect(recovered.rows.filter((row) => row.role === 'assistant').map((row) => row.id)).toEqual([assistant.id]);
    const fixture = await page.evaluate(() => ({ filters: Number(localStorage.getItem('or3:e2e:context-filter-count')),
        requests: JSON.parse(localStorage.getItem('or3:e2e:context-requests') ?? '[]') as Array<{ model: string; messages_sha256: string }> }));
    expect(fixture.filters).toBe(1); expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests.map((request) => request.model)).toEqual(['context-fixture-small', 'context-fixture-large']);
    expect(fixture.requests[1]!.messages_sha256).toBe(fixture.requests[0]!.messages_sha256);
    await info.attach('context-recovery-assertions', { contentType: 'application/json', body: JSON.stringify({ source: process.env.OR3_CONTEXT_SOURCE_SHA ?? 'unrecorded',
        fixtureVersion: 2, userId: savedUser.id, assistantId: assistant.id, assertions: ['one saved user', 'same assistant ID', 'reload recovery', 'final filter once', 'same final messages'], ...fixture }) });
    const screenshot = info.outputPath('context-recovery.png'); await page.screenshot({ path: screenshot, animations: 'disabled' });
    await info.attach('context-recovery', { path: screenshot, contentType: 'image/png' });
});

for (const theme of ['blank', 'retro', 'cyberpunk']) {
    test(`${theme} Files preserves keyboard focus and fits mobile and zoom layouts`, async ({ page, context }, info) => {
        test.setTimeout(120_000);
        await context.addCookies([{ name: 'or3_active_theme', value: theme, domain: '127.0.0.1', path: '/' }]);
        await page.addInitScript(theme => localStorage.setItem('activeTheme', theme), theme);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
        await page.goto(`${chatPage}?workspace=1&files=bounded`);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
        await page.getByRole('button', { name: 'Files', exact: true }).click();
        const files = page.locator('#main-content').getByRole('region', { name: 'Workspace Files' });
        await expect(files.getByText('61 items', { exact: true })).toBeVisible();
        const mountedRows = files.getByRole('listitem');
        await expect(mountedRows.first()).toBeVisible();
        expect(await mountedRows.count()).toBeLessThan(61);
        await uploadWorkspaceFiles(files, { name: 'keyboard.md', mimeType: 'text/markdown', buffer: Buffer.from('Keyboard and layout proof.') });
        await files.getByRole('textbox', { name: 'Search Files' }).fill('keyboard.md');
        const open = files.getByRole('button', { name: 'Open keyboard.md', exact: true });
        await expect(files.getByRole('listitem')).toHaveCount(1);
        for (const width of [390, 320, 640]) {
            await page.setViewportSize({ width, height: 844 });
            await page.evaluate(zoom => { document.documentElement.style.zoom = zoom; }, width === 640 ? '2' : '1');
            await open.focus();
            await page.keyboard.press('Enter');
            const preview = page.getByRole('complementary', { name: 'File preview', exact: true });
            await expect(preview).toContainText('Keyboard and layout proof.');
            await page.keyboard.press('Escape');
            await expect(preview).toHaveCount(0);
            await expect(open).toBeFocused();
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
            const path = info.outputPath(`files-${theme}-${width}.png`);
            await page.screenshot({ path, animations: 'disabled' });
            await info.attach('files-layout', { path, contentType: 'image/png' });
        }
        await page.setViewportSize({ width: 1280, height: 844 });
        await page.evaluate(() => { document.documentElement.style.zoom = '1'; });
        await page.getByRole('tab').first().click();
        await send(page, 'journey:workspace-edit');
        await expect(page.getByText('Workspace edit staged for review.', { exact: true })).toBeVisible({ timeout: 30_000 });
        const card = page.getByRole('region', { name: 'Document changes' });
        for (const width of [390, 320, 640]) {
            await page.setViewportSize({ width, height: 844 });
            await page.evaluate(zoom => { document.documentElement.style.zoom = zoom; }, width === 640 ? '2' : '1');
            const review = card.getByRole('button', { name: 'Review changes', exact: true });
            await review.focus(); await page.keyboard.press('Enter');
            const dialog = page.getByRole('dialog', { name: 'Review document changes' });
            await expect(dialog).toBeVisible();
            await expect(dialog.getByRole('button', { name: 'Apply changes', exact: true })).toBeVisible();
            expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
            await page.keyboard.press('Escape');
            await expect(dialog).toHaveCount(0);
            await expect(review).toBeFocused();
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
            const path = info.outputPath(`review-${theme}-${width}.png`);
            await page.screenshot({ path, animations: 'disabled' });
            await info.attach('review-layout', { path, contentType: 'image/png' });
        }
    });
}

test('a trashed source receipt reports unavailable and preserves the chat draft', async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
    await page.goto(`${chatPage}?workspace=1`);
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 45_000 });
    await send(page, 'journey:workspace-find');
    const source = page.getByRole('button', { name: 'Open source: Workspace evidence', exact: true });
    await expect(source).toBeVisible({ timeout: 30_000 });
    await input.fill('Preserved unavailable-source draft');
    await page.getByRole('button', { name: 'Files', exact: true }).click();
    const files = page.locator('#main-content').getByRole('region', { name: 'Workspace Files' });
    const row = files.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Open Workspace evidence', exact: true }) });
    await row.getByRole('button', { name: /^More actions for/ }).click();
    await page.getByRole('menuitem', { name: 'Move to trash', exact: true }).click();
    await expect(row).toHaveCount(0);
    await page.getByRole('tab').first().click();
    await source.click();
    await expect(page.getByRole('status').filter({ hasText: /this source is unavailable/i })).toBeVisible();
    await expect(input).toContainText('Preserved unavailable-source draft');
    await expect(page.getByRole('textbox', { name: 'Document body' })).toHaveCount(0);
    const path = info.outputPath('unavailable-source-draft.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach('unavailable-source-draft', { path, contentType: 'image/png' });
});

for (const prompt of ['journey:workspace-find', 'journey:workspace-create', 'journey:workspace-project', 'journey:workspace-edit']) {
    test(`disabled workspace tools remain unavailable for ${prompt}`, async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
        await page.goto(`${chatPage}?workspace=1`);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        const settings = page.locator('.chat-settings-popover');
        await settings.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
        await settings.getByRole('button', { name: /^Workspace/ }).click();
        const workspaceTools = settings.getByRole('switch', { name: 'Select all', exact: true });
        await expect(workspaceTools).toBeChecked();
        await workspaceTools.click();
        await expect(workspaceTools).not.toBeChecked();
        await settings.getByRole('button', { name: 'Close chat settings', exact: true }).click();
        await send(page, prompt);
        await expect(page.getByText('Workspace tools unavailable in this fixture.', { exact: true })).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole('button', { name: /^Open source:/ })).toHaveCount(0);
        await expect(page.getByRole('region', { name: 'Document changes' })).toHaveCount(0);
        const path = info.outputPath('disabled-workspace-tools.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('disabled-workspace-tools', { path, contentType: 'image/png' });
    });
}

for (const fixture of [
    { name: 'chat-reference.md', mimeType: 'text/markdown', text: 'Reusable saffron upload marker.' },
    { name: 'counts.csv', mimeType: 'text/csv', text: 'item,count\nbricks,38\nmulch,15\n' },
]) test(`regular text upload (${fixture.name}) keeps the chat draft and saves a reusable file reference`, async ({ page }, info) => {
    await openChat(page);
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('Keep my draft');
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
    await (await chooser).setFiles({ name: fixture.name, mimeType: fixture.mimeType, buffer: Buffer.from(fixture.text) });
    await expect(input).toContainText('Keep my draft');
    const remove = page.getByRole('button', { name: 'Remove ' + fixture.name, exact: true });
    await expect(remove).toBeVisible();
    await expect(input).toHaveText('Keep my draft');
    await expect(page.locator('.cm-text-user')).toHaveCount(0);
    const path = info.outputPath('text-upload-reference.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach('text-upload-reference', { path, contentType: 'image/png' });
    await remove.click();
    await expect(remove).toHaveCount(0);
    await expect(input).toHaveText('Keep my draft');
});

test('Files opens in a workspace tab and returns a reference to the preserved chat draft', async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
    await page.goto(`${chatPage}?workspace=1`);
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible({ timeout: 45_000 });
    await input.fill('Preserved Files draft');
    await page.getByRole('button', { name: 'Files', exact: true }).click();
    const files = page.locator('#main-content').getByRole('region', { name: 'Workspace Files', exact: true });
    await expect(files).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Cannot switch page', { exact: true })).toHaveCount(0);
    await uploadWorkspaceFiles(files, { name: 'draft-reference.md', mimeType: 'text/markdown', buffer: Buffer.from('Saffron Files handoff marker.') });
    const row = files.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Open draft-reference.md', exact: true }) });
    await expect(row).toBeVisible();
    const path = info.outputPath('files-workspace-tab.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach('files-workspace-tab', { path, contentType: 'image/png' });
    await row.getByRole('button', { name: 'Open draft-reference.md', exact: true }).click();
    await page.getByRole('button', { name: 'Ask in chat', exact: true }).click();
    await expect(input).toBeVisible({ timeout: 30_000 });
    await expect(input).toContainText('Preserved Files draft');
    await expect(input).toContainText('draft-reference.md');
    await expect(input).toBeFocused();
    await expect(page.locator('.cm-text-user')).toHaveCount(0);
    const returned = info.outputPath('files-chat-draft-return.png');
    await page.screenshot({ path: returned, animations: 'disabled' });
    await info.attach('files-chat-draft-return', { path: returned, contentType: 'image/png' });
});

for (const kind of ['image', 'pdf'] as const) {
    test(`saved ${kind} uses native removable attachments without sending the draft`, async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
        let clientURL: string | undefined;
        page.on('request', request => {
            if (/\/db\/client\.ts(?:\?|$)/.test(request.url())) clientURL = request.url();
        });
        await page.goto(`${chatPage}?workspace=1`);
        const input = page.getByRole('textbox', { name: 'Message input' });
        await expect(input).toBeVisible({ timeout: 45_000 });
        await input.fill('Preserved attachment draft');
        const name = kind === 'image' ? 'saved-image.png' : 'saved-document.pdf';
        const upload = { name, mimeType: kind === 'image' ? 'image/png' : 'application/pdf', buffer: kind === 'image'
            ? Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1cAAAAASUVORK5CYII=', 'base64')
            : Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF') };
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
        await (await chooser).setFiles(upload);
        const removeAttachment = page.getByRole('button', { name: kind === 'image' ? 'Remove image' : 'Remove PDF', exact: true });
        await expect(removeAttachment).toBeVisible();
        const badge = (await removeAttachment.boundingBox())!;
        expect(badge.width).toBeCloseTo(badge.height, 1);
        // Chips appear during intake; wait for this original's committed catalog owner.
        expect(clientURL).toBeTruthy();
        await expect.poll(() => page.evaluate(async ({ url, filename }) => {
            const client = await import(url);
            const row = await client.getDb().posts.where('[postType+title]').equals(['or3:file', filename]).first();
            return row && !row.deleted ? row.title : null;
        }, { url: clientURL!, filename: name }), { timeout: 15_000 }).toBe(name);
        await removeAttachment.click();
        await page.getByRole('button', { name: 'Files', exact: true }).click();
        const files = page.locator('#main-content').getByRole('region', { name: 'Workspace Files' });
        await files.getByRole('button', { name: `Open ${name}`, exact: true }).click();
        const preview = page.getByRole('complementary', { name: 'File preview', exact: true });
        if (kind === 'image') await expect(preview.getByRole('img', { name, exact: true })).toBeVisible();
        else await expect(preview.locator('.preview-note')).toBeVisible();
        await expect(preview.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();
        if (kind === 'pdf') {
            // Keep the synchronized catalog row but remove its local original.
            // This fixture has Cloud storage disabled, so there is no remote copy to fetch.
            const original = await page.evaluate(async ({ url, name }) => {
                const { getDb } = await import(url);
                const db = getDb();
                const meta = await db.file_meta.filter((row: { name: string }) => row.name === name).first();
                const row = await db.file_blobs.get(meta.hash);
                const bytes = [...new Uint8Array(await row.blob.arrayBuffer())];
                await db.file_blobs.delete(row.hash);
                return { hash: row.hash, mime: row.blob.type, bytes };
            }, { url: clientURL!, name });
            await preview.getByRole('button', { name: 'Ask in chat', exact: true }).click();
            const failure = files.getByRole('alert').filter({ hasText: 'Files action failed' });
            await expect(failure).toContainText('The original file is unavailable. Try again or upload the file again.');
            await page.context().setOffline(true);
            try {
                await preview.getByRole('button', { name: 'Ask in chat', exact: true }).click();
                await expect(failure).toContainText('Original file unavailable offline. Connect and retry.');
            } finally {
                await page.context().setOffline(false);
            }
            await expect(preview).toBeVisible();
            await page.evaluate(async ({ url, original }) => {
                const { getDb } = await import(url);
                await getDb().file_blobs.put({
                    hash: original.hash,
                    blob: new Blob([new Uint8Array(original.bytes)], { type: original.mime }),
                });
            }, { url: clientURL!, original });
        }
        await preview.getByRole('button', { name: 'Ask in chat', exact: true }).click();
        await expect(input).toContainText('Preserved attachment draft');
        await expect(input).toBeFocused();
        await expect(removeAttachment).toBeVisible();
        await expect(page.locator('.cm-text-user')).toHaveCount(0);
        const path = info.outputPath(`saved-${kind}-handoff.png`);
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('native-attachment-handoff', { path, contentType: 'image/png' });
        await removeAttachment.click();
        await expect(removeAttachment).toHaveCount(0);
        await expect(input).toContainText('Preserved attachment draft');
    });
}

test('Files batch retry preserves other failed items and already saved catalog entries', async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
    await page.goto(`${chatPage}?workspace=1&files=retry`);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
    await page.getByRole('button', { name: 'Files', exact: true }).click();
    const files = page.locator('#main-content').getByRole('region', { name: 'Workspace Files' });
    await uploadWorkspaceFiles(files, ['saved.md', 'retry.md', 'denied.md'].map(name => ({
        name, mimeType: 'text/markdown', buffer: Buffer.from(`Unique catalog content: ${name}`),
    })));
    const failures = files.getByRole('list', { name: 'Failed uploads' });
    await expect(failures.getByRole('listitem')).toHaveCount(2);
    await expect(files.getByRole('button', { name: 'Open saved.md', exact: true })).toBeVisible();
    await failures.getByRole('listitem').filter({ hasText: 'retry.md' }).getByRole('button', { name: 'Retry upload', exact: true }).click();
    await expect(files.getByRole('button', { name: 'Open retry.md', exact: true })).toBeVisible();
    await expect(failures.getByRole('listitem')).toHaveCount(1);
    await expect(failures).toContainText('denied.md');
    await expect(files.getByRole('button', { name: 'Open saved.md', exact: true })).toBeVisible();
    const path = info.outputPath('batch-retry-preserved-outcomes.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach('batch-retry-preserved-outcomes', { path, contentType: 'image/png' });
});

test('Files management preserves content when removing project associations and confirms permanent entry removal', async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
    await page.goto(`${chatPage}?workspace=1`);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
    await page.getByRole('button', { name: 'Files', exact: true }).click();
    const files = page.locator('#main-content').getByRole('region', { name: 'Workspace Files' });
    await uploadWorkspaceFiles(files, { name: 'managed.csv', mimeType: 'text/csv', buffer: Buffer.from('name,value\nsaffron,preserved') });
    const item = (title: string) => files.getByRole('listitem').filter({ has: page.getByRole('button', { name: `Open ${title}`, exact: true }) });
    await item('managed.csv').getByRole('button', { name: 'More actions for managed.csv', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    const rename = page.getByRole('dialog', { name: 'Rename item' });
    await rename.getByRole('textbox', { name: 'Item title' }).fill('Managed original');
    await rename.getByRole('button', { name: 'Save title', exact: true }).click();
    await expect(rename).toHaveCount(0);
    await item('Managed original').getByRole('button', { name: 'More actions for Managed original', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Add to project', exact: true }).click();
    const association = page.getByRole('dialog', { name: 'Add to project' });
    await association.getByRole('combobox', { name: 'Project', exact: true }).click();
    await page.getByRole('option', { name: 'Workspace fixture project', exact: true }).click();
    await association.getByRole('button', { name: 'Add to project', exact: true }).click();
    await expect(association).toHaveCount(0);
    await files.getByRole('combobox', { name: 'Filter by project' }).click();
    await page.getByRole('option', { name: 'Workspace fixture project', exact: true }).click();
    await expect(item('Managed original')).toBeVisible();
    await item('Managed original').getByRole('button', { name: 'More actions for Managed original', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Move to trash', exact: true }).click();
    await files.getByRole('button', { name: 'Trash', exact: true }).click();
    await expect(item('Managed original').getByRole('button', { name: 'Restore', exact: true })).toBeVisible();
    await item('Managed original').getByRole('button', { name: 'Restore', exact: true }).click();
    await files.getByRole('button', { name: 'Back to files', exact: true }).click();
    await expect(item('Managed original')).toBeVisible();
    await item('Managed original').getByRole('button', { name: 'More actions for Managed original', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Add to project', exact: true }).click();
    await association.getByRole('combobox', { name: 'Project', exact: true }).click();
    await page.getByRole('option', { name: 'Workspace fixture project', exact: true }).click();
    await association.getByRole('button', { name: 'Remove from project', exact: true }).click();
    await expect(association).toHaveCount(0);
    await expect(item('Managed original')).toHaveCount(0);
    await files.getByRole('combobox', { name: 'Filter by project' }).click();
    await page.getByRole('option', { name: 'All projects', exact: true }).click();
    await item('Managed original').getByRole('button', { name: 'More actions for Managed original', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Move to trash', exact: true }).click();
    await files.getByRole('button', { name: 'Trash', exact: true }).click();
    await item('Managed original').getByRole('button', { name: 'Restore', exact: true }).click();
    await files.getByRole('button', { name: 'Back to files', exact: true }).click();
    await item('Managed original').getByRole('button', { name: 'Open Managed original', exact: true }).click();
    await expect(page.getByRole('complementary', { name: 'File preview', exact: true })).toContainText('saffron,preserved');
    await page.keyboard.press('Escape');
    await item('Managed original').getByRole('button', { name: 'More actions for Managed original', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Move to trash', exact: true }).click();
    await files.getByRole('button', { name: 'Trash', exact: true }).click();
    await item('Managed original').getByRole('button', { name: 'More actions for Managed original', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Remove entry', exact: true }).click();
    const removal = page.getByRole('dialog', { name: 'Remove from Files?' });
    await expect(removal).toContainText('Copies used by chats and other saved work will remain available.');
    await removal.getByRole('button', { name: 'Remove catalog entry', exact: true }).click();
    await expect(item('Managed original')).toHaveCount(0);
    await page.reload();
    await expect(files).toBeVisible({ timeout: 45_000 });
    await expect(item('Managed original')).toHaveCount(0);
    const path = info.outputPath('managed-files-after-reload.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach('managed-files-after-reload', { path, contentType: 'image/png' });
});

test('Files stores active content as download-only bytes without rendering it', async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
    await page.goto(`${chatPage}?workspace=1`);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
    await page.getByRole('button', { name: 'Files', exact: true }).click();
    const files = page.locator('#main-content').getByRole('region', { name: 'Workspace Files' });
    for (const [name, mimeType, content] of [
        ['active.html', 'text/html', '<script>window.__filesActiveContentExecuted=true</script>'],
        ['active.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" onload="window.__filesActiveContentExecuted=true"></svg>'],
    ]) {
        await uploadWorkspaceFiles(files, { name: name!, mimeType: mimeType!, buffer: Buffer.from(content!) });
        await files.getByRole('button', { name: `Open ${name}`, exact: true }).click();
        const preview = page.getByRole('complementary', { name: 'File preview', exact: true });
        await expect(preview.locator('.preview-note')).toBeVisible();
        await expect(preview.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();
        await expect(preview.locator('img, iframe, object, embed, svg, script')).toHaveCount(0);
        expect(await page.evaluate(() => Reflect.get(window, '__filesActiveContentExecuted'))).toBeUndefined();
        const download = page.waitForEvent('download');
        await preview.getByRole('button', { name: 'Download', exact: true }).click();
        const received = await download;
        const path = info.outputPath(name!);
        await received.saveAs(path);
        const fs = await import('node:fs/promises');
        expect(await fs.readFile(path, 'utf8')).toBe(content);
        await info.attach('active-original-download', { path, contentType: mimeType! });
        await page.keyboard.press('Escape');
    }
});

async function openChat(page: Page, query = ''): Promise<void> {
    await page.context().route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1'
        ? route.continue() : route.abort('blockedbyclient'));
    // Catalog loading can start before the fixture component mounts and
    // installs its fetch harness. Keep that startup request deterministic too.
    await page.route('**/api/__or3-e2e/models*', (route) =>
        route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } })
    );
    await page.goto(chatPage + query);
    await expect(page.getByTestId('production-chat-journey')).toBeVisible({
        timeout: 30_000,
    });
    await expect(page.getByRole('textbox', { name: 'Message input' }))
        .toBeVisible({ timeout: 30_000 });
    // Warm Nuxt's lazily compiled chat graph before exercising persisted state.
    await page.reload();
    await expect(page.getByTestId('production-chat-journey')).toBeVisible({
        timeout: 30_000,
    });
    await expect(page.getByRole('textbox', { name: 'Message input' }))
        .toBeVisible({ timeout: 30_000 });
}

async function send(page: Page, message: string): Promise<void> {
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill(message);
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(page.locator('.cm-text-user').getByText(message, { exact: true })).toBeVisible();
}

async function waitForDurableReply(page: Page, content: string): Promise<void> {
    const threadId = (await page.getByTestId('chat-journey-thread-id').textContent())?.trim();
    // Rendering a delta is not a storage receipt. Refresh the isolated fixture
    // only after its real IndexedDB row crosses the existing batching window.
    await expect.poll(() => page.evaluate(async ({ threadId, content }) => {
        const names = (await indexedDB.databases()).flatMap(({ name }) => name ? [name] : []);
        const matches = await Promise.all(names.map((name) => new Promise<boolean>((resolve) => {
            const open = indexedDB.open(name);
            open.onerror = () => resolve(false);
            open.onsuccess = () => {
                const db = open.result;
                if (!db.objectStoreNames.contains('current_messages')) {
                    db.close();
                    resolve(false);
                    return;
                }
                let found = false;
                const tx = db.transaction('current_messages', 'readonly');
                const rows = tx.objectStore('current_messages').getAll();
                rows.onsuccess = () => {
                    found = rows.result.some((row: { role?: string; thread_id?: string; data?: { content?: unknown } }) =>
                        row.role === 'assistant' && row.thread_id === threadId && row.data?.content === content);
                };
                tx.oncomplete = () => { db.close(); resolve(found); };
                tx.onabort = () => { db.close(); resolve(false); };
            };
        })));
        return matches.some(Boolean);
    }, { threadId, content }), { timeout: 5_000 }).toBe(true);
}

function turnRow(page: Page, text: string) {
    return page.locator('[data-msg-id]').filter({ has: page.getByText(text, { exact: true }) });
}

function turnRequests(page: Page): Promise<Array<Array<{ role: string; text: string }>>> {
    return page.evaluate(() => JSON.parse(localStorage.getItem('or3:e2e:turn-requests') ?? '[]'));
}

async function editTurn(page: Page, oldText: string, newText: string, action = 'Save') {
    const row = turnRow(page, oldText);
    await row.getByRole('button', { name: 'Edit message', exact: true }).click();
    // The original text leaves the DOM while editing.
    const editor = page.locator('.cm-editor-actions').locator('..');
    if (oldText === 'First turn') {
        await expect(editor.getByText(/Existing replies and later messages/)).toBeVisible();
    }
    await editor.locator('[contenteditable="true"]').fill(newText);
    await editor.getByRole('button', { name: action, exact: true, disabled: false }).click();
}

test.describe('ordinary chat queue', () => {
    test.setTimeout(120_000);
    const input = (page: Page) => page.getByRole('textbox', { name: 'Message input' });
    const queue = (page: Page) => page.getByRole('list', { name: 'Queued messages' });
    const release = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('or3:e2e:release-reply')));
    const prompts = async (page: Page) => (await turnRequests(page)).map(request =>
        request.findLast(message => message.role === 'user')?.text);
    const first = 'Plan a day in Victoria.';
    async function start(page: Page, query = '') {
        await openChat(page, '?workspace=1&turns=1&holdFirstReply=1' + query);
        await send(page, first);
        await expect(turnRow(page, 'Start at the harbour.')).toBeVisible();
    }
    async function enqueue(page: Page, text: string, enter = false) {
        await input(page).fill(text);
        if (enter) await input(page).press('Enter');
        else await page.getByRole('button', { name: 'Send after this reply' }).click();
        await expect(queue(page)).toContainText(text);
    }

    test('edits in place and sends one follow-up at a time without clearing the next draft', async ({ page }, info) => {
        await start(page);
        await enqueue(page, 'Add a lunch stop.', true);
        await enqueue(page, 'Estimate the cost.');
        await input(page).fill('How long is the walk?');
        await queue(page).getByRole('button', { name: 'Edit queued message' }).first().click();
        await queue(page).getByRole('textbox', { name: 'Queued message' }).fill('Suggest a café.');
        await queue(page).getByRole('button', { name: 'Save' }).click();
        await expect(queue(page)).toContainText('Suggest a café.');
        await expect(input(page)).toHaveText('How long is the walk?');
        expect(await prompts(page)).toEqual([first]);
        await page.screenshot({ path: info.outputPath('queued-follow-ups.png'), animations: 'disabled' });
        await release(page);
        await expect(turnRow(page, 'Reply to Estimate the cost.')).toBeVisible();
        expect(await prompts(page)).toEqual([first, 'Suggest a café.', 'Estimate the cost.']);
        expect((await turnRequests(page))[2]).toContainEqual({ role: 'assistant', text: 'Reply to Suggest a café.' });
        await expect(queue(page)).toHaveCount(0);
        await expect(input(page)).toHaveText('How long is the walk?');
    });

    test('Send now prioritizes a waiting row and keeps the draft and remaining order', async ({ page }) => {
        await start(page);
        await enqueue(page, 'First');
        await enqueue(page, 'Second');
        await enqueue(page, 'Now');
        await input(page).fill('Still writing');
        const arrows = queue(page).getByRole('button', { name: 'Send now', exact: true });
        await expect(arrows).toHaveCount(3);
        await arrows.last().click();
        await expect(turnRow(page, 'Reply to Second')).toBeVisible();
        await expect(turnRow(page, 'Start at the harbour.')).toBeVisible();
        expect(await prompts(page)).toEqual([first, 'Now', 'First', 'Second']);
        await expect(input(page)).toHaveText('Still writing');
    });

    test('Stop holds the queued text and image across reload until explicitly sent', async ({ page }) => {
        await start(page, '&attachment=1');
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
        await (await chooser).setFiles(fixturePng);
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
        await enqueue(page, 'Suggest a café.');
        await page.getByRole('button', { name: 'Stop generation' }).click();
        const held = queue(page).getByRole('button', { name: 'Send queued message' });
        await expect(held).toBeEnabled();
        await page.reload();
        await expect(held).toBeEnabled({ timeout: 30_000 });
        await expect(queue(page)).toContainText(fixturePng.name);
        expect(await prompts(page)).toEqual([first]);
        await held.click();
        await expect(page.getByText(/^Reply to Suggest a café\./)).toBeVisible();
        expect(await prompts(page)).toEqual([first, expect.stringContaining('Suggest a café.')]);
        expect((await turnRequests(page))[1]).toContainEqual({ role: 'user', text: expect.stringContaining('Suggest a café.'), images: 1 });
    });

    test('undo restores a removed follow-up without sending it unexpectedly', async ({ page }) => {
        await start(page);
        await enqueue(page, 'Estimate the cost.');
        await queue(page).getByRole('button', { name: 'Remove queued message' }).click();
        await expect(queue(page)).toHaveCount(0);
        await page.getByRole('button', { name: 'Undo', exact: true }).click();
        await expect(queue(page)).toContainText('Estimate the cost.');
        await release(page);
        await expect(queue(page).getByRole('button', { name: 'Send queued message' })).toBeEnabled();
        expect(await prompts(page)).toEqual([first]);
    });

    test('a failed follow-up holds the rest and does not replay the failed turn', async ({ page }) => {
        await start(page);
        await enqueue(page, 'journey:error');
        await enqueue(page, 'Estimate the cost.');
        await release(page);
        await expect(queue(page).getByRole('button', { name: 'Send queued message' })).toBeEnabled();
        await expect(queue(page)).toContainText('Estimate the cost.');
        expect(await prompts(page)).toEqual([first, 'journey:error']);
    });

    test('steers on a phone while preserving the partial reply and queued follow-up', async ({ page }, info) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await start(page);
        await enqueue(page, 'Estimate the cost.');
        const stop = page.getByRole('button', { name: 'Stop generation' });
        await expect(stop).toBeInViewport();
        await input(page).fill('Keep it wheelchair accessible.');
        const arrow = page.getByRole('button', { name: 'Send after this reply' });
        await expect(arrow).toBeInViewport();
        await expect(page.locator('[data-chat-input] [aria-label="Queued messages"]')).toHaveCount(0);
        await expect(page.getByText('Steer', { exact: true })).toHaveCount(0);
        await expect(stop).toHaveCount(0);
        await page.screenshot({ path: info.outputPath('steer-phone.png'), animations: 'disabled' });
        const point = await arrow.boundingBox();
        if (!point) throw new Error('Send arrow is hidden');
        const touch = await page.context().newCDPSession(page);
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
            { x: point.x + point.width / 2, y: point.y + point.height / 2 },
        ] });
        await page.waitForTimeout(800); // Hold the same arrow past the steering threshold.
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await touch.detach();
        await expect(turnRow(page, 'Reply to Estimate the cost.')).toBeVisible();
        await expect(turnRow(page, 'Start at the harbour.')).toBeVisible();
        expect(await prompts(page)).toEqual([first, 'Keep it wheelchair accessible.', 'Estimate the cost.']);
        expect((await turnRequests(page))[1]).toContainEqual(expect.objectContaining({
            role: 'assistant', text: expect.stringContaining('Start at the harbour.'),
        }));
        await expect(page.getByText(/Walk along the coast/)).toHaveCount(0);
    });
});

test.describe('production chat journey', () => {
    test('latest-turn actions preserve three turns and send edited history on the next send', async ({ page }, info) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1280, height: 1200 });
        await openChat(page, '?turns=1');
        const prompts = ['First turn', 'Second turn', 'Third turn'];
        for (const prompt of prompts) {
            await send(page, prompt);
            await expect(turnRow(page, 'Reply to ' + prompt)).toBeVisible();
        }
        const retry = { name: 'Retry message', exact: true };
        await expect(page.getByRole('button', retry)).toHaveCount(1);
        await expect(turnRow(page, 'Reply to Third turn').getByRole('button', retry)).toBeVisible();
        await expect(turnRow(page, 'Reply to First turn').getByRole('button', { name: 'Branch conversation' })).toBeVisible();

        const edited = page.getByText('Edited', { exact: true });
        await editTurn(page, prompts[0]!, 'Discarded correction', 'Cancel');
        await editTurn(page, prompts[0]!, prompts[0]!);
        await expect(edited).toHaveCount(0);
        expect(await turnRequests(page)).toHaveLength(3);
        const corrected = 'First turn corrected';
        await editTurn(page, prompts[0]!, corrected);
        await expect(turnRow(page, corrected).getByText('Edited', { exact: true })).toBeVisible();
        await editTurn(page, 'Reply to First turn', 'Corrected first reply');
        await expect(turnRow(page, 'Corrected first reply').getByText('Edited', { exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
        expect(await turnRequests(page)).toHaveLength(3);

        await page.reload();
        await expect(edited).toHaveCount(2);
        const expected = [corrected, 'Corrected first reply', 'Second turn', 'Reply to Second turn', 'Third turn', 'Reply to Third turn'];
        const rows = page.locator('[data-msg-id]');
        await expect(rows).toHaveCount(expected.length);
        for (const [index, text] of expected.entries()) await expect(rows.nth(index).getByText(text, { exact: true })).toBeVisible();
        await send(page, 'Fourth turn');
        await expect(turnRow(page, 'Reply to Fourth turn')).toBeVisible();
        const requests = await turnRequests(page);
        expect(requests).toHaveLength(4);
        expect(requests.at(-1)?.filter(message => message.role !== 'system').map(message => message.text)).toEqual([...expected, 'Fourth turn']);
        await info.attach('edited-history-request', { contentType: 'application/json', body: JSON.stringify(requests.at(-1)) });
    });

    test('answer revisions keep the selected reply and all versions after reload', async ({ page }, info) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1280, height: 1100 });
        await page.context().addCookies([{ name: 'or3_active_theme', value: 'blank', domain: '127.0.0.1', path: '/' }]);
        await page.addInitScript(() => localStorage.setItem('activeTheme', 'blank'));
        await openChat(page, '?turns=1&revisions=1');
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'blank');
        await send(page, 'Earlier prompt');
        const prompt = 'Compare answer versions';
        const reply = (version: number) => 'Reply to ' + prompt + ' — version ' + version;
        const retry = page.getByRole('button', { name: 'Retry message', exact: true });
        const previous = page.getByRole('button', { name: 'Previous answer version', exact: true });
        const next = page.getByRole('button', { name: 'Next answer version', exact: true });
        await send(page, prompt);
        await expect(turnRow(page, reply(1))).toBeVisible();
        await retry.click();
        await expect(turnRow(page, reply(2))).toBeVisible();
        await expect(next).toBeDisabled();
        await previous.click();
        await expect(turnRow(page, reply(1))).toBeVisible();
        await expect(previous).toBeDisabled();
        expect(await turnRequests(page)).toHaveLength(3);

        // Retrying from an older selection appends a third version.
        await retry.click();
        await expect(turnRow(page, reply(3))).toBeVisible();
        await previous.click();
        await expect(turnRow(page, reply(2))).toBeVisible();
        await page.reload();
        await expect(turnRow(page, reply(2))).toBeVisible();
        await expect(turnRow(page, prompt)).toHaveCount(1);
        await expect(turnRow(page, 'Reply to Earlier prompt — version 1')).toBeVisible();
        await previous.click();
        await expect(turnRow(page, reply(1))).toBeVisible();
        await next.click();
        await next.click();
        await expect(turnRow(page, reply(3))).toBeVisible();
        await previous.click();
        await expect(turnRow(page, reply(2))).toBeVisible();
        expect(await turnRequests(page)).toHaveLength(4);

        const pager = page.getByRole('group', { name: 'Answer versions', exact: true });
        const count = pager.getByText('2 / 3', { exact: true });
        const answerRow = turnRow(page, reply(2));
        const branchButton = answerRow.getByRole('button', { name: 'Branch conversation' });
        for (const width of [390, 1280]) {
            await page.setViewportSize({ width, height: 1100 });
            await expect(count).toBeVisible();
            await expect.poll(() => count.evaluate(label => {
                const range = document.createRange();
                range.selectNodeContents(label);
                return range.getClientRects().length;
            })).toBe(1);
            const bounds = (await pager.boundingBox())!;
            const left = (await previous.boundingBox())!;
            const right = (await next.boundingBox())!;
            const label = (await count.boundingBox())!;
            const branch = (await branchButton.boundingBox())!;
            expect(left.x + left.width).toBeLessThanOrEqual(label.x);
            expect(label.x + label.width).toBeLessThanOrEqual(right.x);
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
            expect(branch.x + branch.width <= bounds.x || branch.y + branch.height <= bounds.y).toBe(true);
            const branchBackground = () => branchButton.evaluate(async button => {
                await Promise.allSettled(button.getAnimations().map(animation => animation.finished));
                return getComputedStyle(button).backgroundColor;
            });
            await page.mouse.move(0, 0);
            const idleBackground = await branchBackground();
            await branchButton.hover();
            await expect.poll(branchBackground).not.toBe(idleBackground);
            const actionHover = await branchBackground();
            await previous.hover();
            await expect(previous).toHaveCSS('background-color', actionHover);
            expect({ width: left.width, height: left.height }).toEqual({ width: branch.width, height: branch.height });
            await info.attach(`revision-controls-${width}`, { body: await answerRow.screenshot(), contentType: 'image/png' });
        }

        await send(page, 'Follow up on the selected answer');
        await expect(turnRow(page, 'Reply to Follow up on the selected answer — version 1')).toBeVisible();
        const requests = await turnRequests(page);
        expect(requests).toHaveLength(5);
        expect(requests.at(-1)?.filter(message => message.role === 'assistant').map(message => message.text))
            .toEqual(['Reply to Earlier prompt — version 1', reply(2)]);
        await page.reload();
        await expect(turnRow(page, reply(2))).toBeVisible();
        await expect(next).toBeEnabled();
        await expect(retry).toHaveCount(1);
        await info.attach('selected-answer-context', { contentType: 'application/json', body: JSON.stringify(requests.at(-1)) });
    });

    test('editing a failed prompt replaces only its obsolete saved request on explicit Retry', async ({ page }, info) => {
        test.setTimeout(120_000);
        await openChat(page, '?turns=1&context=1&holdEdit=1');
        const initial = 'journey:context-reject before correction';
        const corrected = 'Corrected failed prompt';
        await send(page, initial);
        const failed = page.getByRole('alert', { name: 'Response failed', exact: true });
        await expect(failed).toBeVisible();
        await editTurn(page, initial, corrected);
        await expect(page.getByTestId('production-chat-journey')).toHaveAttribute('data-edit-held', 'true');
        const dialogs: string[] = [];
        page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
        await page.evaluate(() => setTimeout(() => location.reload(), 0));
        await expect.poll(() => dialogs).toEqual(['beforeunload']);
        await expect(page.locator('.cm-editor-actions').locator('..').locator('[contenteditable="true"]')).toHaveText(corrected);
        await page.evaluate(() => window.dispatchEvent(new Event('or3:e2e:release-edit')));
        // The editor itself also displays the corrected text before the write commits.
        await expect(turnRow(page, corrected).getByText('Edited', { exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
        expect(await turnRequests(page)).toHaveLength(1);

        // Retry copies edit_id. Disable the artificial write stall before reloading.
        await page.evaluate(() => {
            const url = new URL(location.href);
            url.searchParams.delete('holdEdit');
            history.replaceState(history.state, '', url);
        });
        await page.reload();
        await expect(turnRow(page, corrected).getByText('Edited', { exact: true })).toBeVisible();
        const retry = page.getByRole('button', { name: 'Retry message', exact: true });
        await expect(retry).toHaveCount(1);
        await retry.click();
        await expect(turnRow(page, 'Reply to ' + corrected)).toBeVisible();
        const requests = await turnRequests(page);
        expect(requests).toHaveLength(2);
        expect(requests[1]?.filter(message => message.role === 'user').map(message => message.text)).toEqual([corrected]);
        await expect(turnRow(page, initial)).toHaveCount(0);
        await expect(failed).toHaveCount(0);
        expect(dialogs).toEqual(['beforeunload']);
        await info.attach('corrected-retry-request', { contentType: 'application/json', body: JSON.stringify(requests[1]) });
    });

    test('a retry waiting in one pane expires when another pane sends a newer turn', async ({ page, context }, info) => {
        test.setTimeout(120_000);
        await openChat(page, '?turns=1&holdRetry=1');
        await send(page, 'Previously latest turn');
        await expect(turnRow(page, 'Reply to Previously latest turn')).toBeVisible();
        const peer = await context.newPage();
        try {
            await openChat(peer, '?turns=1');
            await expect(turnRow(peer, 'Reply to Previously latest turn')).toBeVisible();
            const retry = { name: 'Retry message', exact: true };
            await turnRow(page, 'Reply to Previously latest turn').getByRole('button', retry).click();
            await expect(page.getByTestId('production-chat-journey')).toHaveAttribute('data-retry-held', 'true');
            await send(peer, 'New turn from another pane');
            await expect(turnRow(peer, 'Reply to New turn from another pane')).toBeVisible();
            await waitForDurableReply(peer, 'Reply to New turn from another pane');
            await page.evaluate(() => window.dispatchEvent(new Event('or3:e2e:release-retry')));
            await expect(page.getByText('Retry did not start', { exact: true })).toBeVisible();
            await expect(turnRow(page, 'Reply to Previously latest turn')).toBeVisible();
            const requests = await turnRequests(page);
            expect(requests).toHaveLength(2);
            await page.reload();
            await expect(turnRow(page, 'Reply to Previously latest turn')).toBeVisible();
            await expect(turnRow(page, 'Reply to New turn from another pane').getByRole('button', retry)).toBeVisible();
            await info.attach('stale-retry-requests', { contentType: 'application/json', body: JSON.stringify(requests) });
        } finally {
            await peer.close();
        }
    });

    test('chat keeps literal LaTeX in code while rendering prose math after reload', async ({ page }, info) => {
        test.setTimeout(120_000);
        await openChat(page);
        await send(page, 'journey:literal-math');
        const markdown = page.locator('.cm-markdown-assistant');
        const verify = async () => {
            await expect(markdown).toContainText('End of math sample.');
            const inlineCode = markdown.locator('code').filter({ hasNot: page.locator('[data-line-number]') });
            for (const literal of ['\\[inline\\]', '\\[double`tick\\]', '\\[neighbor\\]']) {
                await expect(inlineCode.filter({ hasText: literal })).toHaveCount(1);
            }
            for (const literal of ['\\[indented\\]', '\\[fenced\\]']) {
                await expect(markdown.locator('pre').filter({ hasText: literal })).toHaveCount(1);
            }
            await expect(markdown.locator('.katex')).toHaveCount(2);
            await expect(markdown.locator('code .katex')).toHaveCount(0);
        };
        await verify();
        await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
        await page.reload();
        await verify();
        const screenshot = info.outputPath('literal-code-and-prose-math.png');
        await page.screenshot({ path: screenshot, animations: 'disabled' });
        await info.attach('literal-code-and-prose-math', { path: screenshot, contentType: 'image/png' });
        await info.attach('rendered-markdown', { body: await markdown.innerHTML(), contentType: 'text/html' });
    });

    test('mobile More keeps nested confirmations above the sheet and releases their stacking after close and unmount', async ({ page }, info) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.context().addCookies([
            { name: 'or3_active_theme', value: 'blank', domain: '127.0.0.1', path: '/' },
            { name: 'or3_workspace_profile_v1', value: encodeURIComponent(JSON.stringify({ version: 1, workspaceId: 'local', profileId: 'standard-or3' })), domain: '127.0.0.1', path: '/' },
        ]);
        // Keep the Nuxt development badge clear of the bottom-right More button.
        await page.addInitScript(() => localStorage.setItem('my-bad:overlay:dock', 'bottom-left'));
        await openChat(page, '?workspace=1');
        const settingsLevel = async () => {
            await page.getByRole('button', { name: 'Settings', exact: true }).click();
            const settings = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Close chat settings', exact: true }) });
            await expect(settings).toBeVisible();
            const level = await settings.evaluate(element => getComputedStyle(element).zIndex);
            await page.getByRole('button', { name: 'Close chat settings', exact: true }).click();
            await expect(settings).toBeHidden();
            return level;
        };
        const baselineLevel = await settingsLevel();
        const openMore = async () => {
            await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
            await page.getByRole('button', { name: 'More options', exact: true }).click();
            await expect(page.getByRole('dialog', { name: 'More', exact: true })).toBeVisible();
        };
        await openMore();
        await page.getByRole('button', { name: 'Disconnect from OpenRouter', exact: true }).click();
        const confirmation = page.getByRole('dialog', { name: 'Disconnect OpenRouter?', exact: true });
        await expect(confirmation).toBeVisible();
        await expect(page.locator('body')).toHaveAttribute('data-or3-more-open', '');
        const sheetLevel = await page.locator('.more-sheet-root').evaluate(element => Number(getComputedStyle(element).zIndex));
        expect(await confirmation.evaluate(element => Number(getComputedStyle(element).zIndex))).toBeGreaterThan(sheetLevel);
        const overlays = page.locator('body > [data-slot="overlay"]');
        await expect(overlays).toHaveCount(1);
        expect(await overlays.evaluateAll((elements, level) => elements.every(element => Number(getComputedStyle(element).zIndex) > level), sheetLevel)).toBe(true);
        // A normal click proves the nested portal is above the sheet's backdrop.
        await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(confirmation).toBeHidden();
        await expect(page.getByRole('dialog', { name: 'More', exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog', { name: 'More', exact: true })).toBeHidden();
        await page.keyboard.press('Escape');
        await expect(page.locator('body')).not.toHaveAttribute('data-or3-more-open');
        expect(await settingsLevel()).toBe(baselineLevel);
        await openMore();
        await page.setViewportSize({ width: 1280, height: 900 });
        await expect(page.locator('#mobile-bottom-nav')).toHaveCount(0);
        await expect(page.getByRole('dialog', { name: 'More', exact: true })).toHaveCount(0);
        await expect(page.locator('body')).not.toHaveAttribute('data-or3-more-open');
        expect(await settingsLevel()).toBe(baselineLevel);
        await info.attach('more-stacking-lifecycle', { contentType: 'application/json', body: JSON.stringify({ baselineLevel, sheetLevel, checks: ['nested Cancel receives click', 'close restores stacking', 'unmount restores stacking'] }) });
    });

    test('model name and identifier searches keep the exact model visible in a large catalog', async ({ page }, info) => {
        const models = [
            { id: 'openai/gpt-4.1-mini', name: 'OpenAI: GPT-4.1 Mini', context_length: 1_000_000 },
            { id: 'openai/gpt-4.1-mini:batch', name: 'OpenAI: GPT-4.1 Mini (batch)', context_length: 1_000_000 },
            ...Array.from({ length: 110 }, (_,i) => ({ id: `openai/gpt-other-${i}`, name: `OpenAI: GPT Other ${i}`,
                description: 'A model for general conversation.', context_length: 128_000 })),
        ].map((model) => ({ ...model, pricing: { prompt: '0.000001', completion: '0.000001' },
            architecture: { input_modalities: ['text'], output_modalities: ['text'] }, supported_parameters: ['tools'] }));
        await routeModels(page, models);
        await page.goto(`${chatPage}?workspace=1`);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('button', { name: 'Model catalog Browse and compare available models.', exact: true }).click();
        const catalog = page.getByRole('dialog', { name: 'Model catalog', exact: true });
        const query = catalog.getByRole('textbox', { name: 'Search models', exact: true });
        // Home/End must also focus rows outside the virtualized DOM window.
        const firstDetails = catalog.getByRole('button', { name: 'Details for OpenAI: GPT-4.1 Mini', exact: true });
        await firstDetails.focus();
        await page.keyboard.press('End');
        await expect(catalog.getByRole('button', { name: 'Details for OpenAI: GPT Other 109', exact: true })).toBeFocused();
        await page.keyboard.press('Home');
        await expect(firstDetails).toBeFocused();
        for (const text of ['gpt-4.1 mini', 'openai/gpt-4.1-mini']) {
            await query.fill(text);
            await expect(catalog.getByRole('listitem')).toHaveCount(2);
            await expect(catalog.getByRole('listitem').filter({ hasText: 'OpenAI: GPT-4.1 Mini' }).first()).toBeVisible();
        }
        const path = info.outputPath('exact-model-search.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('exact-model-search', { path, contentType: 'image/png' });
        // Selecting closes the catalog and leaves the composer usable immediately.
        await catalog.getByRole('button', { name: 'Use model', exact: true }).last().click();
        await expect(catalog).toHaveCount(0);
        await page.getByRole('textbox', { name: 'Message input' }).fill('journey:model-selection-send');
        await page.getByRole('button', { name: 'Send message', exact: true }).click({ timeout: 1000 });
        await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toBeVisible();
    });
    test('rapid branching opens one saved child and preserves the original tab', async ({ page }, info) => {
        await page.goto(`${chatPage}?workspace=1`);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
        await send(page, 'journey:branch-reliability');
        await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Send message', exact: true }).waitFor();
        const sourceTitle = await page.getByRole('tab', { selected: true }).innerText();
        await page.getByRole('button', { name: 'Branch conversation', exact: true }).last().dblclick();
        const child = page.getByRole('tab', { name: `${sourceTitle} - fork`, exact: true });
        await expect(child).toHaveAttribute('aria-selected', 'true');
        await expect(child).toHaveCount(1);
        await expect(page.getByRole('tab', { name: sourceTitle, exact: true })).toHaveCount(1);
        await expect(page.getByText('Hello from deterministic stream.', { exact: true }).filter({ visible: true })).toHaveCount(1);
        await page.reload();
        await expect(child).toHaveAttribute('aria-selected', 'true');
        await expect(child).toHaveCount(1);
        const shot = info.outputPath('single-branch-after-reload.png');
        await page.screenshot({ path: shot, animations: 'disabled' });
        await info.attach('single-branch-after-reload', { path: shot, contentType: 'image/png' });
    });

    test('a model without tool support receives no workspace tool definitions', async ({ page }, info) => {
        test.setTimeout(90_000);
        await openPlainChat(page, 'workspace=1');
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
        await send(page, 'journey:workspace-find');
        await expect(page.getByText('Workspace tools unavailable in this fixture.', { exact: true })).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole('button', { name: /^Open source:/ })).toHaveCount(0);
        const path = info.outputPath('model-without-tools.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('model-without-tools', { path, contentType: 'image/png' });
    });

    test('a text-only model continues an image conversation and refuses a new image with guidance', async ({ page }, info) => {
        test.setTimeout(90_000);
        await openPlainChat(page, 'imagehistory=1');
        const input = page.getByRole('textbox', { name: 'Message input' });
        await expect(input).toBeVisible({ timeout: 45_000 });
        await expect(page.getByText('What colour is this image?', { exact: true })).toBeVisible();
        const requests = () => page.evaluate(() => JSON.parse(localStorage.getItem('or3:e2e:plain-requests') ?? '[]') as Array<{ partTypes: string[]; text: string[] }>);

        // The saved image (history and composer carry-forward) never reaches a model that cannot read it.
        await send(page, 'journey:summarize after the image');
        await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toBeVisible({ timeout: 30_000 });
        const [continued] = await requests();
        expect(continued?.partTypes).not.toContain('image_url');
        expect(continued?.text).toContain('What colour is this image?[1 image not sent: the current model cannot read images. Earlier replies may have seen it.]');

        // A newly attached image is refused before any write, with the draft and image kept.
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
        await (await chooser).setFiles(fixturePng);
        await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toBeVisible();
        await input.fill('journey:describe the new image');
        const sendButton = page.getByRole('button', { name: 'Send message', exact: true });
        const warning = page.getByRole('button', { name: 'Attachment compatibility' });
        await expect(warning).toBeVisible();
        await expect(page.getByText('Attachment needs another model', { exact: true })).toHaveCount(0);
        await expect(sendButton).toBeDisabled();
        await expect(page.getByText(/This model can’t read images/)).toHaveCount(0);
        await input.press('Enter');
        await expect(page.getByRole('dialog').getByText(/can’t read images/)).toBeVisible();
        await expect(page.getByRole('button', { name: 'Choose model', exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(input).toHaveText('journey:describe the new image');
        expect(await requests()).toHaveLength(1);
        const path = info.outputPath('text-only-model-image-guidance.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('text-only-model-image-guidance', { path, contentType: 'image/png' });

        // Removing the image clears the guidance; the text-only turn then succeeds.
        await page.getByRole('button', { name: 'Remove image', exact: true }).click();
        await expect(warning).toHaveCount(0);
        await expect(sendButton).toBeEnabled();
        const videoChooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
        await (await videoChooser).setFiles({ name: 'clip.webm', mimeType: 'video/webm', buffer: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]) });
        await expect(sendButton).toBeDisabled();
        await warning.click();
        await expect(page.getByRole('dialog').getByText(/can’t read video/)).toBeVisible();
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'Remove video' }).click();
        await expect(warning).toHaveCount(0);
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toHaveCount(2, { timeout: 30_000 });
        expect((await requests()).every((request) => !request.partTypes.includes('image_url'))).toBe(true);
        await info.attach('text-only-model-requests', { contentType: 'application/json', body: JSON.stringify(await requests()) });
    });

    test('a title-only sidebar miss hands the query to message search', async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
        await page.goto(`${chatPage}?workspace=1`);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
        await send(page, 'journey:palette handoff');
        await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toBeVisible();
        // The reply text is not in the title, so the sidebar list cannot match it.
        await page.getByRole('textbox', { name: 'Filter sidebar by title', exact: true }).fill('deterministic');
        await expect(page.getByText('No matches found', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Search inside messages', exact: true }).click();
        await expect(page.locator('[data-test="command-palette"]')).toBeVisible();
        await expect(page.locator('[data-test="command-palette-input"]')).toHaveValue('deterministic');
        await expect(page.locator('[data-test="command-palette"]').getByRole('option').filter({ hasText: 'journey:palette handoff' }).first())
            .toBeVisible({ timeout: 30_000 });
        const path = info.outputPath('sidebar-message-search-handoff.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('sidebar-message-search-handoff', { path, contentType: 'image/png' });
    });

    test('same-title search results retain distinct source identities until the user chooses', async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
        await page.goto(`${chatPage}?workspace=1&ambiguous=1`);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
        await send(page, 'journey:workspace-find');
        await expect(page.getByText('There are two matching sources. Choose which document to use.', { exact: true })).toBeVisible({ timeout: 30_000 });
        const sources = page.getByRole('button', { name: 'Open source: Workspace evidence', exact: true });
        await expect(sources).toHaveCount(2);
        await expect(page.getByRole('textbox', { name: 'Document body' })).toHaveCount(0);
        const body = page.getByRole('textbox', { name: 'Document body' });
        await sources.first().click();
        await expect(body).toContainText('saffron decision');
        const first = await body.textContent();
        await page.getByRole('tab').first().click();
        await sources.nth(1).click();
        // The editor shows the previous document until the next one has loaded.
        await expect(body).not.toHaveText(first!);
        await expect(body).toContainText('saffron decision');
        expect(`${first} ${await body.textContent()}`).toContain('alternate, second source');
        const path = info.outputPath('distinct-source-identity.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('distinct-source-identity', { path, contentType: 'image/png' });
    });

    test('a stale document proposal offers a fresh read without replacing or sending the draft', async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
        await page.goto(`${chatPage}?workspace=1`);
        const input = page.getByRole('textbox', { name: 'Message input' });
        await expect(input).toBeVisible({ timeout: 45_000 });
        await send(page, 'journey:workspace-edit');
        await expect(page.getByText('Workspace edit staged for review.', { exact: true })).toBeVisible({ timeout: 30_000 });
        const card = page.getByRole('region', { name: 'Document changes' });
        await input.fill('Preserved proposal draft');
        await card.getByRole('button', { name: 'Open document', exact: true }).click();
        const body = page.getByRole('textbox', { name: 'Document body' });
        await expect(body).toBeVisible();
        await body.fill('Later manual content must remain intact.');
        await page.getByRole('tab').first().click();
        await expect(card.getByRole('button', { name: 'Update proposal', exact: true })).toBeVisible();
        await card.getByRole('button', { name: 'Update proposal', exact: true }).click();
        await expect(input).toContainText('Preserved proposal draft');
        await expect(input).toContainText('Workspace evidence');
        await expect(input).toContainText('Read the latest version');
        await expect(input).toBeFocused();
        await expect(card.getByRole('status')).toContainText('Fresh-read request added to your draft');
        await expect(card.getByRole('button', { name: 'Update proposal', exact: true })).toBeDisabled();
        await expect(page.locator('.cm-text-user')).toHaveCount(1);
        const path = info.outputPath('stale-proposal-fresh-read.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('stale-proposal-fresh-read', { path, contentType: 'image/png' });
        await card.getByRole('button', { name: 'Open document', exact: true }).click();
        await expect(body).toContainText('Later manual content must remain intact.');
    });

    test('workspace project creation associates a durable document through normal chat', async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
        await page.goto(`${chatPage}?workspace=1`);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
        await send(page, 'journey:workspace-project');
        await expect(page.getByText('Native workspace document saved.', { exact: true })).toBeVisible({ timeout: 30_000 });
        const source = page.getByRole('button', { name: 'Open source: Workspace project result', exact: true });
        await expect(source).toBeVisible();
        await expect(page.getByRole('button', { name: 'Open source: Workspace saved project', exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Files', exact: true }).click();
        const files = page.locator('#main-content').getByRole('region', { name: 'Workspace Files' });
        await files.getByRole('combobox', { name: 'Filter by project' }).click();
        await page.getByRole('option', { name: 'Workspace saved project', exact: true }).click();
        await expect(files.getByRole('button', { name: 'Open Workspace project result', exact: true })).toBeVisible();
        await expect(files.getByRole('button', { name: 'Open Workspace evidence', exact: true })).toHaveCount(0);
        const path = info.outputPath('workspace-created-project.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('workspace-created-project', { path, contentType: 'image/png' });
        await files.getByRole('button', { name: 'Open Workspace project result', exact: true }).click();
        await page.getByRole('button', { name: 'Open document', exact: true }).click();
        await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText('Durable project saffron result.', { timeout: 30_000 });
        await page.reload();
        await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText('Durable project saffron result.', { timeout: 30_000 });
    });

    test('workspace search/read sources use the production navigation', async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.route('**/api/__or3-e2e/models*', (route) => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
        await page.goto(`${chatPage}?workspace=1`);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
        await send(page, 'journey:workspace-find');
        await expect(page.getByText(/Verified workspace evidence:.*saffron decision/)).toBeVisible({ timeout: 30_000 });
        const source = page.getByRole('button', { name: 'Open source: Workspace evidence', exact: true });
        await expect(source).toBeVisible();
        await expect(page.getByRole('textbox', { name: 'Document body' })).toHaveCount(0);
        const path = info.outputPath('workspace-search-read-receipt.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('workspace-search-read-receipt', { path, contentType: 'image/png' });
        await source.click();
        await expect(page.getByRole('textbox', { name: 'Document body' })).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText('The saffron decision');
        await page.reload();
        await expect(page.getByRole('textbox', { name: 'Document body' })).toBeVisible({ timeout: 30_000 });
    });
    test('workspace edits require review and preserve durable Apply Undo across reload', async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.route('**/api/__or3-e2e/models*', (route) => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
        await page.goto(`${chatPage}?workspace=1`);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
        const storedContent = () => page.evaluate(async () => {
            const id = localStorage.getItem('or3:e2e:workspace-document');
            const names = (await indexedDB.databases()).flatMap(({ name }) => name ? [name] : []);
            for (const name of names) {
                const value = await new Promise<string | null>((resolve) => {
                    const request = indexedDB.open(name);
                    request.onerror = () => resolve(null);
                    request.onsuccess = () => {
                        const db = request.result;
                        if (!db.objectStoreNames.contains('current_posts') || !id) { db.close(); resolve(null); return; }
                        const tx = db.transaction('current_posts', 'readonly');
                        const get = tx.objectStore('current_posts').get(id);
                        let value: string | null = null;
                        get.onsuccess = () => { value = get.result?.content ?? null; };
                        tx.oncomplete = () => { db.close(); resolve(value); };
                        tx.onabort = () => { db.close(); resolve(null); };
                    };
                });
                if (value) return value;
            }
            return null;
        });
        await send(page, 'journey:workspace-edit');
        await expect(page.getByText('Workspace edit staged for review.', { exact: true })).toBeVisible({ timeout: 30_000 });
        const card = page.getByRole('region', { name: 'Document changes' });
        await expect(card.getByRole('button', { name: 'Review changes', exact: true })).toBeVisible();
        await expect.poll(storedContent).toContain('preserve the original source');
        await card.getByRole('button', { name: 'Review changes', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Review document changes' });
        await expect(dialog).toBeVisible();
        await expect(dialog).toContainText('includes review and recovery');
        await expect.poll(storedContent).toContain('preserve the original source');
        const before = info.outputPath('workspace-proposal-before-apply.png');
        await page.screenshot({ path: before, animations: 'disabled' });
        await info.attach('workspace-proposal-before-apply', { path: before, contentType: 'image/png' });
        await dialog.getByRole('button', { name: 'Apply changes', exact: true }).click();
        await expect(card.getByText('Changes saved locally', { exact: true })).toBeVisible();
        await expect.poll(storedContent).toContain('includes review and recovery');
        await page.reload();
        await expect(card.getByText('Changes saved locally', { exact: true })).toBeVisible({ timeout: 30_000 });
        await card.getByRole('button', { name: 'Undo', exact: true }).click();
        await expect(card.getByText('Change undone locally', { exact: true })).toBeVisible();
        await expect.poll(storedContent).toContain('preserve the original source');
        await page.reload();
        await expect(card.getByText('Change undone locally', { exact: true })).toBeVisible({ timeout: 30_000 });
        const after = info.outputPath('workspace-proposal-after-undo.png');
        await page.screenshot({ path: after, animations: 'disabled' });
        await info.attach('workspace-proposal-after-undo', { path: after, contentType: 'image/png' });
        await card.getByRole('button', { name: 'Open document', exact: true }).click();
        await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText('preserve the original source', { timeout: 30_000 });
    });
    test('workspace native creation opens durable content after reload', async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.route('**/api/__or3-e2e/models*', (route) => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
        await page.goto(`${chatPage}?workspace=1`);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
        await send(page, 'journey:workspace-create');
        await expect(page.getByText('Native workspace document saved.', { exact: true })).toBeVisible({ timeout: 30_000 });
        const source = page.getByRole('button', { name: 'Open source: Workspace saved result', exact: true });
        await expect(source).toBeVisible();
        const path = info.outputPath('workspace-created-document-receipt.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('workspace-created-document-receipt', { path, contentType: 'image/png' });
        await source.click();
        await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText('Durable saffron result from chat.', { timeout: 30_000 });
        await page.reload();
        await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText('Durable saffron result from chat.', { timeout: 30_000 });
    });
    for (const theme of ['blank', 'retro', 'cyberpunk']) {
        test(`${theme} responsive messages preserve rich content and touch editing`, async ({ browser }, info) => {
            test.setTimeout(90_000);
            const context = await browser.newContext({
                viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
            });
            const page = await context.newPage();
            await page.addInitScript(() => {
                const errors: string[] = [];
                Object.assign(window, { __responsiveErrors: errors });
                // Observe before Vite handles browser ErrorEvents, which can
                // otherwise disappear from Playwright's pageerror stream.
                window.addEventListener('error', event => {
                    errors.push(event.message);
                });
            });
            try {
                await context.addCookies([
                    { name: 'or3_active_theme', value: theme, domain: '127.0.0.1', path: '/' },
                ]);
                await page.addInitScript((theme) => localStorage.setItem('activeTheme', theme), theme);
                await openChat(page);
                await send(page, 'journey:responsive');
                await expect(page.getByText('End of layout sample.')).toBeVisible();
                await expect(page.locator('.cm-markdown-assistant pre.shiki')).toHaveCount(1);
                const highlightingWorkers = () => page.workers().filter(worker => worker.url().includes('markdown-highlight.worker'));
                await expect.poll(() => highlightingWorkers().length).toBe(1);
                await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
                await page.mouse.move(0, 0);
                for (const button of await page.getByRole('button', {
                    name: /^(Copy message|Retry message|Branch conversation|Edit message)$/,
                }).all()) {
                    const bounds = await button.boundingBox();
                    expect(bounds!.x).toBeGreaterThanOrEqual(0);
                    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
                }
                const edit = page.getByRole('button', { name: 'Edit message' }).last();
                await expect(edit.locator('xpath=ancestor::*[contains(@class,"cm-action-group")]'))
                    .toHaveCSS('opacity', '1');
                await edit.click();
                const draft = page.locator('.cm-editor-assistant [contenteditable="true"]');
                await expect(draft).toBeVisible();
                // Released blocks keep the worker warm for the existing 30-second grace.
                await expect.poll(() => highlightingWorkers().length, { timeout: 35_000 }).toBe(0);
                await page.getByRole('button', { name: 'Cancel', exact: true }).click();
                await expect(page.locator('.cm-markdown-assistant pre.shiki')).toHaveCount(1);
                for (const viewport of [{ width: 320, height: 568 }, { width: 844, height: 390 }, { width: 1920, height: 1080 }]) {
                    await page.setViewportSize(viewport);
                    expect(await page.evaluate(() => document.documentElement.scrollWidth))
                        .toBeLessThanOrEqual(viewport.width);
                    const markdown = page.locator('.cm-markdown-assistant');
                    await expect(markdown.locator('table')).toBeAttached();
                    await expect(markdown.locator('pre')).toBeAttached();
                    expect(await markdown.evaluate((element) => element.scrollWidth - element.clientWidth))
                        .toBeLessThanOrEqual(1);
                    const path = info.outputPath(`messages-${theme}-${viewport.width}x${viewport.height}.png`);
                    await page.screenshot({ path, animations: 'disabled' });
                    await info.attach('responsive-message', { path, contentType: 'image/png' });
                }
                expect(await page.evaluate(() => (window as unknown as { __responsiveErrors: string[] }).__responsiveErrors)).toEqual([]);
                await page.reload();
                await expect(page.getByText('End of layout sample.')).toBeVisible();
                await expect(page.locator('.cm-markdown-assistant pre.shiki')).toHaveCount(1);
                expect(await page.evaluate(() => (window as unknown as { __responsiveErrors: string[] }).__responsiveErrors)).toEqual([]);
            } finally {
                await context.close();
            }
        });
    }

    test('syntax worker preserves language fallbacks and code actions', async ({ page, browserName }, info) => {
        let remoteGrammars = 0;
        // Playwright WebKit does not route this worker's dynamic module fetch.
        // Exercise remote loading only where its response can be controlled;
        // every browser still covers local aliases, escaping and code actions.
        const includeRemote = browserName === 'chromium';
        await openChat(page);
        if (includeRemote) await page.context().route('https://esm.sh/@shikijs/langs@4.4.3/es2022/cpp.mjs', route => {
            remoteGrammars++;
            return route.fulfill({ contentType: 'application/javascript', body: 'export default [{name:"cpp",scopeName:"source.cpp",patterns:[{name:"keyword.control.cpp",match:"return"}]}];' });
        });
        const response = [
            '```ts\nconst answer = 42;\n```',
            '```py\nprint("answer")\n```',
            ...(includeRemote ? ['```cpp\nreturn 42;\n```'] : []),
            '```unknown-language\n<script>literal</script>\n```',
        ].join('\n\n');
        await page.evaluate((content) => {
            const original = window.fetch;
            window.fetch = async (input, init) => {
                const url = input instanceof Request ? input.url : String(input);
                if (!url.includes('/api/__or3-e2e/chat/completions')) return original(input, init);
                return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
            };
            // Capture the clipboard boundary without changing the user's clipboard.
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
                writeText: async (text: string) => { Object.assign(window, { __copiedCode: text }); },
            } });
        }, response);
        await send(page, 'Mixed syntax sample');
        const blocks = page.locator('.cm-markdown-assistant [data-streamdown="code-block"]');
        await expect(blocks).toHaveCount(includeRemote ? 4 : 3);
        await expect(page.locator('.cm-markdown-assistant pre.shiki')).toHaveCount(includeRemote ? 3 : 2);
        expect(remoteGrammars).toBe(includeRemote ? 1 : 0);
        await expect(blocks.nth(1).locator('pre code')).toContainText('print("answer")');
        if (includeRemote) await expect(blocks.nth(2).locator('pre code')).toContainText('return 42;');
        await expect(blocks.last().locator('pre code')).toContainText('<script>literal</script>');
        await expect(blocks.last().locator('script')).toHaveCount(0);
        await blocks.first().getByRole('button', { name: 'Copy', exact: true }).click();
        await expect.poll(() => page.evaluate(() => (Reflect.get(window, '__copiedCode') as string | undefined)?.trimEnd())).toBe('const answer = 42;');
        await expect(blocks.first().getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
        await waitForDurableReply(page, response);
        await info.attach('mixed-syntax', { contentType: 'application/json', body: JSON.stringify({ highlighted: includeRemote ? 3 : 2, plain: 1, remoteGrammars, remoteCovered: includeRemote, copied: 'const answer = 42;' }) });
    });

    test('unavailable syntax worker keeps code readable and downloadable', async ({ page }, info) => {
        let blockedWorkers = 0;
        // Built chunks are `.js`; the dev server serves the worker module as `.ts`.
        await page.route(/markdown-highlight\.worker[^/?#]*\.(?:js|ts)(?:[?#]|$)/, route => {
            blockedWorkers++;
            return route.abort('blockedbyclient');
        });
        await openChat(page);
        await send(page, 'journey:responsive');
        await expect(page.getByText('End of layout sample.')).toBeVisible();
        await expect.poll(() => blockedWorkers).toBe(1);
        const block = page.locator('.cm-markdown-assistant [data-streamdown="code-block"]');
        await expect(block.locator('pre.shiki')).toHaveCount(0);
        const expected = 'const longLine = "' + 'long-code-value'.repeat(30) + '";';
        await expect(block.locator('[data-streamdown="code"]')).toContainText(expected);
        const download = page.waitForEvent('download');
        await block.getByRole('button', { name: 'Download', exact: true }).click();
        const received = await download;
        const path = info.outputPath('unhighlighted-code.ts');
        await received.saveAs(path);
        const fs = await import('node:fs/promises');
        expect((await fs.readFile(path, 'utf8')).trimEnd()).toBe(expected);
        await info.attach('unhighlighted-code', { path, contentType: 'text/plain' });
    });

    test('can stop a continuation without losing the existing partial reply', async ({ page }) => {
        await openChat(page);
        await send(page, 'journey:stop');
        await expect(page.getByText('Partial response before stop.')).toBeVisible();
        await page.getByRole('button', { name: 'Stop generation' }).click();
        await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
        await page.reload();
        await expect(page.getByText('Partial response before stop.')).toBeVisible();
        await page.getByRole('button', { name: 'Continue generation' }).click();
        await expect(page.getByRole('button', { name: 'Stop generation' })).toBeVisible();
        await page.getByRole('button', { name: 'Stop generation' }).click();
        await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
        await page.reload();
        await expect(page.getByText('Partial response before stop.')).toBeVisible();
    });
    test('continues a provider-capped reply in place after reload', async ({ page }, info) => {
        test.setTimeout(120_000);
        await openChat(page, '?turns=1');
        await send(page, 'journey:output-cap');
        const cutoff = page.getByRole('status').filter({ hasText: 'Output limit reached' });
        const continueButton = page.getByRole('button', { name: 'Continue generation', exact: true });
        const firstReply = turnRow(page, 'The trip started');
        await expect(firstReply).toBeVisible();
        const firstNotice = firstReply.getByRole('status').filter({ hasText: 'Output limit reached' });
        await expect(firstNotice).toBeVisible();
        const textBox = (await firstReply.getByText('The trip started', { exact: true }).boundingBox())!;
        const noticeBox = (await firstNotice.boundingBox())!;
        const continueBox = (await continueButton.boundingBox())!;
        expect(noticeBox.y).toBeGreaterThanOrEqual(textBox.y + textBox.height);
        expect(continueBox.y).toBeGreaterThanOrEqual(noticeBox.y + noticeBox.height);
        const replyId = await firstReply.getAttribute('data-msg-id');
        expect(replyId).toBeTruthy();

        await page.reload();
        await expect(firstReply).toHaveAttribute('data-msg-id', replyId!);
        await continueButton.click();
        const extendedReply = turnRow(page, 'The trip started by train and ordered');
        await expect(extendedReply.getByRole('status').filter({ hasText: 'Output limit reached' })).toBeVisible();
        await expect(extendedReply).toHaveAttribute('data-msg-id', replyId!);

        await page.reload();
        await continueButton.click();
        const finishedReply = turnRow(page, 'The trip started by train and ordered dinner.');
        await expect(finishedReply).toHaveAttribute('data-msg-id', replyId!);
        await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
        await expect(continueButton).toHaveCount(0);
        await expect(cutoff).toHaveCount(0);
        await page.reload();
        await expect(finishedReply).toHaveAttribute('data-msg-id', replyId!);
        await expect(cutoff).toHaveCount(0);

        await send(page, 'journey:output-cap empty');
        await expect(cutoff).toHaveCount(1);
        await expect(continueButton).toHaveCount(0);
        await send(page, 'journey:output-cap filtered');
        const filteredReply = turnRow(page, 'The provider filtered this reply.');
        await expect(filteredReply.getByRole('status').filter({ hasText: 'provider refused or filtered' })).toBeVisible();
        await expect(continueButton).toHaveCount(0);
        await page.reload();
        await expect(filteredReply.getByRole('status').filter({ hasText: 'provider refused or filtered' })).toBeVisible();
        await expect(continueButton).toHaveCount(0);
        await info.attach('output-limit-requests', { contentType: 'application/json',
            body: JSON.stringify((await turnRequests(page)).map(request => request.filter(message => message.role === 'assistant'))) });
    });

    test('recovers a partial foreground response after refresh during streaming', async ({ page }) => {
        test.setTimeout(120_000);
        await openChat(page);
        await send(page, 'journey:refresh');
        await expect(page.getByText('Partial response before refresh. Ready to recover.')).toBeVisible({ timeout: 30_000 });
        await waitForDurableReply(page, 'Partial response before refresh. Ready to recover.');
        await page.reload();
        await expect(page.getByText('Partial response before refresh. Ready to recover.')).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole('button', { name: 'Continue generation', exact: true }).last()).toBeVisible({ timeout: 35_000 });
        await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
        await expect(page.getByText(/Response interrupted.*Continue/)).toBeVisible();
        await expect(page.getByText(/Late response from the old page/)).toHaveCount(0);
    });
    for (const fault of ['quota', 'abort'] as const) test(`${fault} during user turn persistence keeps the draft and retries once without duplicate messages`, async ({ page }, info) => {
        test.setTimeout(120_000);
        await openChat(page);
        await page.evaluate((fault) => {
            const original = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function (...args: Parameters<typeof original>) {
                const value = args[0] as { role?: string };
                if (this.name !== 'current_messages' || value?.role !== 'user') return original.apply(this, args);
                if (fault === 'quota') throw new DOMException('Synthetic user-turn storage full', 'QuotaExceededError');
                const request = original.apply(this, args);
                this.transaction.abort();
                return request;
            };
            const originalFetch = globalThis.fetch.bind(globalThis);
            const state = { providerRequests: 0, restore: () => { IDBObjectStore.prototype.put = original; } };
            globalThis.fetch = (input, init) => {
                const url = input instanceof Request ? input.url : String(input);
                if (url.includes('/api/__or3-e2e/chat/completions')) state.providerRequests++;
                return originalFetch(input, init);
            };
            (window as unknown as { recoverySendState: typeof state }).recoverySendState = state;
        }, fault);
        const input = page.getByRole('textbox', { name: 'Message input' });
        await input.fill('journey:complete');
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        const feedback = page.getByText(fault === 'abort' ? 'Could not save locally'
            : 'Browser storage full').first();
        await expect(feedback).toBeVisible();
        await expect(input).toHaveText('journey:complete');
        await expect(page.locator('.cm-text-user').getByText('journey:complete', { exact: true })).toHaveCount(0);
        expect(await page.evaluate(() => (window as unknown as { recoverySendState: { providerRequests: number } }).recoverySendState.providerRequests)).toBe(0);
        await page.evaluate(() => (window as unknown as { recoverySendState: { restore: () => void } }).recoverySendState.restore());
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toBeVisible({ timeout: 30_000 });
        await waitForDurableReply(page, 'Hello from deterministic stream.');
        await expect(input).toHaveText('');
        await expect(page.locator('.cm-text-user').getByText('journey:complete', { exact: true })).toHaveCount(1);
        expect(await page.evaluate(() => (window as unknown as { recoverySendState: { providerRequests: number } }).recoverySendState.providerRequests)).toBe(1);
        await page.reload();
        await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toBeVisible({ timeout: 30_000 });
        await expect(page.locator('.cm-text-user').getByText('journey:complete', { exact: true })).toHaveCount(1);
        await info.attach('user-turn-save-recovery', { body: JSON.stringify({ fault, refusedBeforeProvider: true, recoveredWithoutDuplicateUser: true }), contentType: 'application/json' });
    });
    test('clears a saved message before the provider responds and preserves the next draft', async ({ page }, info) => {
        await openChat(page);
        // Hold the fixture transport before it returns response headers. The
        // real send pipeline must still save the turn and clear its composer.
        await page.evaluate(() => {
            const originalFetch = globalThis.fetch.bind(globalThis);
            const responseGate = new Promise<void>((resolve) => {
                window.addEventListener('journey:release-provider', () => resolve(), { once: true });
            });
            globalThis.fetch = async (input, init) => {
                const url = input instanceof Request ? input.url : String(input);
                if (url.includes('/api/__or3-e2e/chat/completions')) {
                    await responseGate;
                }
                return originalFetch(input, init);
            };
        });
        const input = page.getByRole('textbox', { name: 'Message input' });
        try {
            await send(page, 'journey:delayed-provider');
            await expect(input).toHaveText('');
            await expect(page.getByRole('button', { name: 'Stop generation' })).toBeVisible();
            await expect(page.getByText('Hello from deterministic stream.')).toHaveCount(0);
            const path = info.outputPath('saved-message-cleared-before-response.png');
            await page.screenshot({ path, animations: 'disabled' });
            await info.attach('saved-message-cleared-before-response', { path, contentType: 'image/png' });
            await input.fill('Keep this next draft.');
        } finally {
            await page.evaluate(() => window.dispatchEvent(new Event('journey:release-provider')));
        }
        await expect(page.getByText('Hello from deterministic stream.')).toBeVisible();
        await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
        await expect(input).toHaveText('Keep this next draft.');
        await waitForDurableReply(page, 'Hello from deterministic stream.');
        await page.reload();
        await expect(page.locator('.cm-text-user').getByText('journey:delayed-provider', { exact: true })).toBeVisible();
        await expect(page.getByText('Hello from deterministic stream.')).toBeVisible();
    });

    test('stops an admitted request before its outgoing filter resolves', async ({
        page,
    }) => {
        await openChat(page);
        const input = page.getByRole('textbox', { name: 'Message input' });
        await input.fill('journey:admission-stop');
        await page.getByRole('button', { name: 'Send message' }).click();
        await page.getByRole('button', { name: 'Stop generation' }).click();
        await expect(
            page.getByRole('button', { name: 'Send message' })
        ).toBeVisible();
        await expect(input).toHaveText('journey:admission-stop');
        await expect(
            page.getByText('Hello from deterministic stream.')
        ).toHaveCount(0);
    });

    test('recovers in a second tab after the streaming owner renews its lease then closes', async ({ context, page }, info) => {
        test.setTimeout(100_000);
        await openChat(page);
        await send(page, 'journey:multitab');
        await expect(page.getByText('Partial response shared across tabs.')).toBeVisible();
        await waitForDurableReply(page, 'Partial response shared across tabs.');
        const viewer = await context.newPage();
        try {
            await openChat(viewer);
            await expect(viewer.getByText('Partial response shared across tabs.')).toBeVisible({ timeout: 30_000 });
            await expect(page.getByText('Partial response shared across tabs. Owner made progress.'))
                .toBeVisible({ timeout: 25_000 });
            await waitForDurableReply(page, 'Partial response shared across tabs. Owner made progress.');
            await page.close();
            await expect(viewer.getByRole('button', { name: 'Continue generation', exact: true }).last())
                .toBeVisible({ timeout: 35_000 });
            const latestReply = viewer.getByText('Partial response shared across tabs. Owner made progress.', { exact: true });
            await expect(latestReply).toHaveCount(1);
            await expect(latestReply).toBeVisible();
            await expect(viewer.getByRole('button', { name: 'Send message' })).toBeVisible();
            await viewer.getByRole('textbox', { name: 'Message input' }).fill('follow-up ready');
            await expect(viewer.getByRole('button', { name: 'Send message' })).toBeEnabled();
            await expect(viewer.getByText('journey:multitab', { exact: true })).toHaveCount(1);
            await expect(viewer.getByText(/Late response after the owner closed/)).toHaveCount(0);
            const path = info.outputPath('second-tab-recovery.png');
            await viewer.screenshot({ path, animations: 'disabled' });
            await info.attach('second-tab-recovery', { path, contentType: 'image/png' });
            await viewer.reload();
            await expect(viewer.getByText('journey:multitab', { exact: true })).toHaveCount(1, { timeout: 30_000 });
            await expect(viewer.getByRole('button', { name: 'Continue generation', exact: true }).last()).toBeVisible();
            await expect(latestReply).toHaveCount(1);
            await expect(latestReply).toBeVisible();
        } finally {
            await viewer.close();
        }
    });

    test('retains the durable user turn and settles when filters remove model input', async ({
        page,
    }) => {
        await openChat(page);
        await send(page, 'journey:empty');
        await expect(
            page.getByRole('button', { name: 'Send message' })
        ).toBeVisible();
        await expect(
            page.getByRole('button', { name: 'Stop generation' })
        ).toHaveCount(0);
        await expect(
            page.getByText('Hello from deterministic stream.')
        ).toHaveCount(0);
        await page.reload();
        await expect(
            page.getByText('journey:empty', { exact: true })
        ).toBeVisible();
        await expect(
            page.getByRole('button', { name: 'Send message' })
        ).toBeVisible();
    });

    test('first math reply has its styles before any visible formula frame', async ({ page }, info) => {
        let delayedStyles = 0;
        // A warm Nuxt dev server adds previously visited routes' stylesheets to
        // the HTML. Start cold for KaTeX so the renderer must load its own CSS.
        await page.route('**/__or3-chat-journey-test', async route => {
            const response = await route.fetch();
            const body = (await response.text()).replace(
                /<link\b[^>]*href="\/_nuxt\/@fs\/[^"]*\/katex\/dist\/katex\.min\.css"[^>]*>/g, '');
            await route.fulfill({ response, body });
        });
        // Built CSS is flat under `/_nuxt/`; the dev server serves package CSS from nested paths.
        await page.route(/\/_nuxt\/.*\.css(?:[?#]|$)/, async route => {
            const response = await route.fetch();
            const body = await response.text();
            if (body.includes('.katex-mathml')) {
                delayedStyles++;
                await new Promise(resolve => setTimeout(resolve, 200));
            }
            await route.fulfill({ response, body });
        });
        await page.addInitScript(() => {
            const observation = { frames: 0, unstyled: 0, frame: 0, heights: [] as number[] };
            Object.assign(window, { __mathStyleFrames: observation });
            const sample = () => {
                const formula = document.querySelector('.cm-assistant .katex');
                const semantic = formula?.querySelector('.katex-mathml');
                if (formula && semantic && formula.getClientRects().length) {
                    observation.frames++;
                    if (getComputedStyle(semantic).position !== 'absolute') observation.unstyled++;
                    if (observation.heights.length < 20) observation.heights.push(formula.getBoundingClientRect().height);
                }
                observation.frame = requestAnimationFrame(sample);
            };
            observation.frame = requestAnimationFrame(sample);
        });
        const reply = '$$\\int_0^1 x^2 dx = \\frac{1}{3}$$\n\nMath reply complete.';
        await openChat(page);
        expect(delayedStyles, 'empty chat keeps the Markdown styles lazy').toBe(0);
        await page.evaluate(content => {
            const original = window.fetch;
            window.fetch = async (input, init) => {
                const url = input instanceof Request ? input.url : String(input);
                if (!url.includes('/api/__or3-e2e/chat/completions')) return original(input, init);
                return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
            };
        }, reply);
        await send(page, 'Show a formula first.');
        try {
            await expect(page.getByText('Math reply complete.', { exact: true })).toBeVisible();
            await expect(page.locator('.cm-assistant .katex-mathml')).toHaveCSS('position', 'absolute');
            await expect.poll(() => page.evaluate(() => (window as unknown as {
                __mathStyleFrames: { frames: number };
            }).__mathStyleFrames.frames)).toBeGreaterThan(1);
            await waitForDurableReply(page, reply);
            const observation = await page.evaluate(() => (window as unknown as {
                __mathStyleFrames: { frames: number; unstyled: number; heights: number[] };
            }).__mathStyleFrames);
            const receipt = info.outputPath('first-math-frames.json');
            await writeFile(receipt, JSON.stringify({ delayedStyles, ...observation }, null, 2));
            await info.attach('first-math-frames', { path: receipt, contentType: 'application/json' });
            expect(delayedStyles).toBeGreaterThan(0);
            expect(observation.unstyled).toBe(0);
            await page.screenshot({ path: info.outputPath('first-math-styled.png'), animations: 'disabled' });
        } finally {
            await page.evaluate(() => cancelAnimationFrame((window as unknown as {
                __mathStyleFrames: { frame: number };
            }).__mathStyleFrames.frame));
        }
    });

    test('streams a response and restores its durable thread after reload', async ({
        page,
    }) => {
        await openChat(page);
        await send(page, 'journey:complete');

        await expect(
            page.getByRole('button', { name: 'Stop generation' })
        ).toBeVisible();
        await expect(page.getByText('Hello from deterministic stream.'))
            .toBeVisible();
        await expect(
            page.getByRole('button', { name: 'Send message' })
        ).toBeVisible();
        await expect(page.getByTestId('chat-journey-thread-id'))
            .not.toHaveText('new-thread');

        await page.reload();
        await expect(page.getByText('journey:complete', { exact: true }))
            .toBeVisible();
        await expect(page.getByText('Hello from deterministic stream.'))
            .toBeVisible();
    });

    test('stops an in-flight stream and persists only the accepted partial text', async ({
        page,
    }) => {
        await openChat(page);
        await send(page, 'journey:stop');

        await expect(page.getByText('Partial response before stop.'))
            .toBeVisible();
        // Pending actions retain their layout but are hidden from accessibility.
        // A visible-only query selects the preceding user's enabled button.
        const branch = page.locator('.cm-assistant').last().getByRole('button', {
            name: 'Branch conversation', exact: true, includeHidden: true,
        });
        await expect(branch).toBeHidden();
        await expect(branch).toBeDisabled();
        await page.getByRole('button', { name: 'Stop generation' }).click();
        await expect(
            page.getByRole('button', { name: 'Send message' })
        ).toBeVisible();
        await expect(branch).toBeVisible();
        await expect(branch).toBeEnabled();
        await page.waitForTimeout(1_400);
        await expect(page.getByText(/Late response that must be ignored/))
            .toHaveCount(0);

        await page.reload();
        await expect(page.getByText('Partial response before stop.'))
            .toBeVisible();
        await expect(page.getByText(/Late response that must be ignored/))
            .toHaveCount(0);
    });

    test('deletes a chat after a mid-stream failure without crashing the workspace', async ({ page }, info) => {
        test.setTimeout(120_000);
        const componentErrors: string[] = [];
        page.on('pageerror', error => componentErrors.push(error.stack ?? error.message));
        page.on('console', message => {
            if (message.type() === 'error' && message.text().includes('[production-chat-journey] captured component error')) componentErrors.push(message.text());
        });
        await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
        await page.goto(`${chatPage}?workspace=1`);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 60_000 });
        await send(page, 'journey:error');
        await expect(page.getByRole('alert', { name: 'Response failed', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Stop generation' })).toHaveCount(0);
        // Automatic title generation uses the scripted title endpoint.
        await page.getByRole('button', { name: 'Actions for Scripted conversation', exact: true }).click();
        await page.getByRole('button', { name: 'Delete', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Delete chat', exact: true });
        await expect(dialog).toBeVisible();
        await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
        await expect(dialog).toBeHidden();
        expect(componentErrors).toEqual([]);
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
        await expect(page.getByText('journey:error', { exact: true })).toHaveCount(0);
        await expect(page.getByRole('heading', { name: 'Something went wrong', exact: true })).toHaveCount(0);
        expect(componentErrors).toEqual([]);
        await send(page, 'journey:complete');
        await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toBeVisible();
        const path = info.outputPath('delete-failed-chat-recovered.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('delete-failed-chat-recovered', { path, contentType: 'image/png' });
    });

    for (const prompt of ['journey:error', 'journey:error-empty']) test(`surfaces ${prompt} after reload and retries the persisted user turn`, async ({ page }, info) => {
        await openChat(page);
        await send(page, prompt);

        const failedResponse = page.getByRole('alert', { name: 'Response failed', exact: true });
        await expect(failedResponse).toBeVisible();
        await expect(failedResponse).not.toContainText('Deterministic provider failure');
        await expect(page.getByRole('button', { name: 'Stop generation' })).toHaveCount(0);
        if (prompt === 'journey:error') await expect(page.getByText('Partial response before failure.')).toBeVisible();
        const shot = info.outputPath('failed-response.png');
        await page.screenshot({ path: shot, animations: 'disabled' });
        await info.attach('failed-response', { path: shot, contentType: 'image/png' });
        await page.reload();
        await expect(failedResponse).toBeVisible();
        const retry = page.getByRole('button', { name: 'Retry message', exact: true });
        await expect(retry).toHaveCount(1);
        await expect(page.locator('[data-msg-id]').filter({ has: failedResponse }).getByRole('button', { name: 'Retry message', exact: true })).toBeVisible();
        await retry.click();

        await expect(page.getByText('Recovered after retry.')).toBeVisible();
        // Accepted retries supersede the selected turn; reload must not
        // resurrect the failed partial reply or duplicate its user prompt.
        await expect(page.getByText('Partial response before failure.'))
            .toHaveCount(0);
        await expect(page.getByText(prompt, { exact: true })).toHaveCount(1);
        await expect(failedResponse).toHaveCount(0);

        await page.reload();
        await expect(page.getByText(prompt, { exact: true })).toHaveCount(1);
        await expect(page.getByText('Recovered after retry.')).toBeVisible();
        await expect(page.getByText('Partial response before failure.'))
            .toHaveCount(0);
    });

    // The toast is transient; the failed turn must keep the same classified text
    // inline, from the persisted row, without losing the `stream_interrupted`
    // sentinel that gates Continue/retry.
    for (const status of [404, 402, 401]) test(`provider ${status} leaves inline failed-turn text matching the toast after reload`, async ({ page }, info) => {
        const prompt = `journey:http-${status}`;
        await openChat(page);
        await send(page, prompt);

        const failedResponse = page.getByRole('alert', { name: 'Response failed', exact: true });
        await expect(failedResponse).toBeVisible();
        const toastDescription = page.locator('[data-slot="description"]').first();
        await expect(toastDescription).toBeVisible();
        const toastText = (await toastDescription.innerText()).trim();
        const inlineText = (await failedResponse.innerText()).trim();
        const genericCopy = 'The AI response could not be completed. Try sending your message again.';
        expect(toastText.length).toBeGreaterThan(0);
        expect(toastText).not.toBe(genericCopy);
        expect(inlineText).toBe(toastText);

        const readFailedRow = () => page.evaluate(async () => {
            const remembered = localStorage.getItem('or3:e2e:production-chat-thread');
            for (const { name } of await indexedDB.databases()) {
                if (!name) continue;
                const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
                if (!db.objectStoreNames.contains('current_messages')) { db.close(); continue; }
                const rows = await new Promise<Array<{ role: string; pending: boolean; error?: string | null; data?: Record<string, unknown> | null; thread_id: string }>>((resolve, reject) => {
                    const request = db.transaction('current_messages', 'readonly').objectStore('current_messages').getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
                }); db.close();
                const row = rows.filter((candidate) => candidate.thread_id === remembered && candidate.role === 'assistant').at(-1);
                if (row) return { pending: row.pending, error: row.error ?? null, envelope: typeof row.data?.error_envelope === 'string' ? row.data.error_envelope : null };
            }
            return null;
        });
        await expect.poll(async () => (await readFailedRow())?.pending).toBe(false);
        const stored = (await readFailedRow())!;
        // Sentinel and Continue/retry contract are unchanged; the envelope is additive.
        expect(stored.error).toBe('stream_interrupted');
        expect(stored.envelope).toBeTruthy();
        expect(stored.envelope).not.toContain('UPSTREAM-DETAIL-MUST-NOT-RENDER');
        const envelope = JSON.parse(stored.envelope!) as { error: { code: string; status?: number } };
        expect(envelope.error.code).toMatch(/^ERR_/);
        await expect(page.getByText('UPSTREAM-DETAIL-MUST-NOT-RENDER')).toHaveCount(0);

        await page.reload();
        await expect(failedResponse).toBeVisible();
        await expect(failedResponse).toHaveText(toastText);
        await expect(page.getByRole('button', { name: 'Retry message', exact: true }).last()).toBeVisible();
        await expect(page.getByText('UPSTREAM-DETAIL-MUST-NOT-RENDER')).toHaveCount(0);

        await info.attach(`provider-${status}-failed-turn`, { contentType: 'application/json', body: JSON.stringify({
            status, toastText, inlineAfterFailure: inlineText, inlineAfterReload: (await failedResponse.innerText()).trim(),
            storedError: stored.error, envelopeCode: envelope.error.code, envelopeStatus: envelope.error.status ?? null,
            assertions: ['inline equals toast', 'not generic copy', 'error stays stream_interrupted', 'envelope has no upstream text', 'inline equals toast after reload'],
        }, null, 2) });
        const shot = info.outputPath(`provider-${status}-failed-turn.png`);
        await page.screenshot({ path: shot, animations: 'disabled' });
        await info.attach(`provider-${status}-failed-turn-screenshot`, { path: shot, contentType: 'image/png' });
    });
});

// Uses the gated route's scripted transport and real controller/writer. The
// fixture buttons are not product compaction actions; PageShell/card/navigation
// are the installed production path under qualification.
test('PageShell compaction summary reload and original landmark navigation', { tag: '@workspace-recovery' }, async ({ page }, info) => {
    test.setTimeout(120_000);
    const componentErrors: string[] = [];
    page.on('pageerror', error => componentErrors.push(error.message));
    page.on('console', message => {
        if (message.type() === 'error' && message.text().includes('[production-chat-journey] captured component error')) {
            componentErrors.push(message.text());
        }
    });
    await page.route('**/api/__or3-e2e/models*', (route) => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
    await page.route('**openrouter.ai/**', (route) => route.abort());
    await page.goto(`${chatPage}?compaction=1`);
    await expect(page.getByTestId('fixture-compact')).toBeVisible({ timeout: 45_000 });
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
    // The composer can appear before the async tab bar. Warm reload must wait
    // for that chrome, otherwise WebKit cancels its loader in the old document.
    await expect(page.getByRole('tab', { name: 'Compaction original evidence', exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByTestId('fixture-compact')).toBeVisible();
    const source = await page.evaluate(() => localStorage.getItem('or3:e2e:compaction-source'));
    expect(source).toBeTruthy();
    const readRows = () => page.evaluate(async (source) => {
        const names = (await indexedDB.databases()).flatMap(({ name }) => name ? [name] : []);
        for (const name of names) {
            const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
            if (!db.objectStoreNames.contains('current_messages') || !db.objectStoreNames.contains('current_threads')) { db.close(); continue; }
            const tx = db.transaction(['current_threads', 'current_messages'], 'readonly');
            const read = <T>(store: string) => new Promise<T[]>((resolve, reject) => { const request = tx.objectStore(store).getAll(); request.onsuccess = () => resolve(request.result as T[]); request.onerror = () => reject(request.error); });
            const [threads, messages] = await Promise.all([
                read<{ id: string; parent_thread_id?: string; summary_message_id?: string; branch_mode?: string;
                    clock: number; updated_at: number; last_message_at?: number }>('current_threads'),
                read<{ id: string; thread_id: string; role: string; pending?: boolean; data: { content?: unknown; kind?: string; compaction?: { model: string; anchor_message_id: string } } }>('current_messages'),
            ]);
            db.close();
            if (threads.some((row) => row.id === source)) return { sourceRows: messages.filter((row) => row.thread_id === source), children: threads.filter((row) => row.parent_thread_id === source), summaries: messages.filter((row) => row.data.kind === 'compaction'), totalMessages: messages.length };
        }
        throw new Error('The isolated fixture source was not found in IndexedDB');
    }, source);
    const original = await readRows(); expect(original.sourceRows).toHaveLength(5); expect(original.children).toHaveLength(0);
    const input = page.getByRole('textbox', { name: 'Message input' }); await input.fill('Keep this unsent source draft.');
    const before = info.outputPath('compaction-original-before.png'); await page.screenshot({ path: before, animations: 'disabled' }); await info.attach('original-before', { path: before, contentType: 'image/png' });
    await page.getByTestId('fixture-hold-summary').check(); await page.getByTestId('fixture-compact').click();
    await expect(page.getByTestId('fixture-compaction-state')).toHaveText('generating');
    await page.getByTestId('fixture-cancel-compaction').click();
    await expect(page.getByTestId('fixture-compaction-state')).toHaveText('failed');
    await expect(input).toHaveText('Keep this unsent source draft.');
    expect(await readRows()).toEqual(original);
    await page.getByTestId('fixture-hold-summary').uncheck(); await page.getByTestId('fixture-compact').click();
    await expect(page.getByTestId('fixture-compaction-state')).toHaveText('complete');
    const card = page.locator('[data-compaction-card]'); await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'View original · message 4', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveText('Keep this unsent source draft.');
    await page.getByRole('tab', { name: 'Compaction original evidence — compacted', exact: true }).click();
    await expect(card).toBeVisible();
    let saved = await readRows(); expect(saved.sourceRows).toEqual(original.sourceRows); expect(saved.children).toHaveLength(1); expect(saved.summaries).toHaveLength(1); expect(saved.totalMessages).toBe(original.totalMessages + 1);
    expect(saved.children[0]).toMatchObject({ branch_mode: 'compacted', summary_message_id: saved.summaries[0]!.id });
    expect(saved.summaries[0]).toMatchObject({ role: 'system', pending: false, data: { compaction: { model: 'scripted-compaction-model:exact-route', anchor_message_id: `${source}-tool-evidence` } } });
    await page.reload(); await expect(card).toBeVisible(); expect(await readRows()).toEqual(saved);
    await send(page, 'journey:summary-only-continuation');
    await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toBeVisible({ timeout: 30_000 });
    const continuation = await page.evaluate(() => {
        const requests = JSON.parse(localStorage.getItem('or3:e2e:compaction-requests') ?? '[]') as Array<{ model: string; messages: Array<{ role: string; content: unknown }> }>;
        return requests.findLast((request) => request.messages.some((message) => message.role === 'user'
            && JSON.stringify(message.content).includes('journey:summary-only-continuation')));
    });
    expect(continuation).toBeTruthy();
    const userMessages = continuation!.messages.filter((message) => message.role === 'user'); expect(userMessages).toHaveLength(1);
    expect(JSON.stringify(userMessages[0]!.content)).toContain('journey:summary-only-continuation');
    expect(continuation!.messages.some((message) => message.role === 'assistant' || message.role === 'tool')).toBe(false);
    expect(JSON.stringify(continuation)).toContain('## Objective'); expect(JSON.stringify(continuation)).not.toContain('Original decision:');
    expect(JSON.stringify(continuation)).not.toContain('history_scope');
    await info.attach('summary-only-provider-body', { contentType: 'application/json', body: JSON.stringify(continuation) });
    const savedAfterContinuation = await readRows(); expect(savedAfterContinuation.sourceRows).toEqual(saved.sourceRows);
    expect(savedAfterContinuation.children).toHaveLength(saved.children.length);
    for (const child of saved.children) {
        // Ordinary continuation updates activity/revision, while lineage and
        // the saved summary identity remain unchanged.
        const { clock: _clock, updated_at: _updatedAt, last_message_at: _activity, ...lineage } = child;
        expect(savedAfterContinuation.children.find((row) => row.id === child.id)).toMatchObject(lineage);
    }
    expect(savedAfterContinuation.summaries).toEqual(saved.summaries);
    expect(savedAfterContinuation.totalMessages).toBe(saved.totalMessages + 2); saved = savedAfterContinuation;
    await expect(card.locator('details')).not.toHaveAttribute('open');
    await card.locator('summary').click(); await expect(card.locator('details')).toHaveAttribute('open', '');
    await expect(card.getByText('Historical reference generated by scripted-compaction-model:exact-route. Verify details in the original conversation.')).toBeVisible();
    await expect(card.locator('[data-compaction-summary]')).toContainText('app/example.ts');
    await expect(card.getByRole('button', { name: /Edit|Retry|Continue/ })).toHaveCount(0);
    const after = info.outputPath('compaction-summary-after.png'); await page.screenshot({ path: after, animations: 'disabled' }); await info.attach('summary-after', { path: after, contentType: 'image/png' });
    await card.getByRole('button', { name: 'View original · message 4', exact: true }).click();
    const anchor = page.locator(`[data-msg-id="${source}-anchor"]`); await expect(anchor).toBeVisible(); await expect(anchor).toContainText('Original anchor: implementation is pending.');
    // WebKit can expose the new row before its bounding box is available.
    // Keep the viewport assertion retryable while navigation settles.
    await expect.poll(async () => {
        const bounds = await anchor.boundingBox();
        return Boolean(bounds && bounds.y + bounds.height > 0 && bounds.y < 720);
    }).toBe(true);
    expect(await readRows()).toEqual(saved);
    await page.reload(); await expect(card).toBeVisible(); await card.locator('summary').click();
    // The source tab's durable draft must survive reload and subsequent
    // child/landmark navigation without needing to enter it again.
    await card.getByRole('button', { name: 'View original · message 4', exact: true }).click();
    await expect(anchor).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Compaction original evidence', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(input).toHaveText('Keep this unsent source draft.');
    await page.getByRole('tab', { name: 'Compaction original evidence — compacted', exact: true }).click();
    await expect(card).toBeVisible();
    if (await card.locator('details').getAttribute('open') === null) await card.locator('summary').click();
    await card.getByRole('button', { name: 'Preserve the exact source path', exact: true }).click();
    await expect(anchor).toBeVisible();
    await anchor.locator('summary.tool-call-indicator-summary').click();
    await expect(anchor.getByText('Canonical tool evidence: preserve app/example.ts exactly.', { exact: true })).toBeVisible();
    expect(await readRows()).toEqual(saved);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveText('Keep this unsent source draft.');
    const originalNavigation = info.outputPath('compaction-original-navigation.png'); await page.screenshot({ path: originalNavigation, animations: 'disabled' }); await info.attach('original-navigation', { path: originalNavigation, contentType: 'image/png' });
    await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
    await send(page, 'journey:new-after-compaction');
    await expect(page.getByText('Hello from deterministic stream.', { exact: true }).filter({ visible: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('tab', { selected: true })).not.toHaveText('Compaction original evidence — compacted');
    const afterNew = await readRows(); expect(afterNew.sourceRows).toEqual(saved.sourceRows); expect(afterNew.children).toEqual(saved.children); expect(afterNew.summaries).toEqual(saved.summaries);
    expect(componentErrors, 'Unexpected component/module errors during the compaction journey').toEqual([]);
    });


test('Files review regressions preserve preview identity, native images, project fallback and bounded invalidation', async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: { data: [], links: { next: null }, total_count: 0 } }));
    await page.goto(chatPage + '?workspace=1&files=review');
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 45_000 });
    await page.getByRole('button', { name: 'Files', exact: true }).click();
    const files = page.locator('#main-content').getByRole('region', { name: 'Workspace Files' });
    await files.getByRole('button', { name: 'Open Workspace evidence', exact: true }).click();
    const preview = page.getByRole('complementary', { name: 'File preview', exact: true });
    await expect(preview).toContainText('Native document with an embedded image.');
    await page.waitForTimeout(500); // Allow the original-byte branch to settle before checking its error state.
    await expect(files.getByRole('alert')).toHaveCount(0);
    await uploadWorkspaceFiles(files, { name: 'other-file.txt', mimeType: 'text/plain', buffer: Buffer.from('Other original bytes.') });
    const other = files.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Open other-file.txt', exact: true }) });
    await other.getByRole('button', { name: /^More actions/ }).click();
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    await expect(page.locator('.files-inspector .preview-summary h2')).toHaveText('Workspace evidence');
    await expect(page.locator('.files-inspector')).toContainText('Native document with an embedded image.');
    await page.getByRole('dialog', { name: 'Rename item', exact: true }).getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Measure unrelated file update', exact: true }).click();
    await expect.poll(async () => { const value = await page.getByTestId('files-review-measurement').textContent(); return value ? JSON.parse(value).metadataQueryRows : Infinity; }).toBeLessThanOrEqual(2);
    await files.getByRole('combobox', { name: 'Filter by project', exact: true }).click();
    await page.getByRole('option', { name: 'Workspace fixture project', exact: true }).click();
    await expect(other).toHaveCount(0);
    await page.getByRole('button', { name: 'Remove fixture project', exact: true }).click();
    await expect(other).toBeVisible();
    await expect(files.getByRole('combobox', { name: 'Filter by project', exact: true })).toContainText('All projects');
    await expect(files.getByRole('alert')).toHaveCount(0);
    const path = info.outputPath('review-files-preview.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach('review-files-preview', { path, contentType: 'image/png' });
});


test('catalog selection stays with its chat across split panes and reload', async ({ page }, info) => {
    const models = ['pane-first', 'pane-second'].map(id => ({ id, name: id, created: 1, context_length: 32000,
        supported_parameters: ['tools'], architecture: { input_modalities: ['text'], output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' } }));
    await routeModels(page, models);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${chatPage}?workspace=1`);
    const panes = page.locator('.chat-container-root:visible');
    const choose = async (index: number, id: string) => {
        await panes.nth(index).getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('button', { name: /^Model catalog/ }).click();
        const catalog = page.getByRole('dialog', { name: 'Model catalog', exact: true });
        await catalog.locator(`[data-model-id="${id}"]`).getByRole('button', { name: 'Use model', exact: true }).click();
    };
    const send = async (index: number, text: string) => {
        await panes.nth(index).getByRole('textbox', { name: 'Message input' }).fill(text);
        await panes.nth(index).getByRole('button', { name: 'Send message', exact: true }).click();
        await expect(panes.nth(index).getByText(text, { exact: true })).toBeVisible();
    };
    await expect(panes).toHaveCount(1);
    await choose(0, 'pane-first');
    await send(0, 'First pane message');
    await page.getByRole('button', { name: 'New split', exact: true }).click();
    await expect(panes).toHaveCount(2);
    await send(1, 'Second pane message');
    await choose(1, 'pane-second');
    const savedChoices = () => page.evaluate(async () => {
        const name = (await indexedDB.databases()).find(entry => entry.name?.startsWith('or3-db'))?.name;
        if (!name) return [];
        const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
        const rows = await new Promise<Array<{ name: string; value: string }>>((resolve, reject) => { const request = db.transaction('current_kv').objectStore('current_kv').getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
        db.close();
        return rows.filter(row => row.name.startsWith('chat-model:')).map(row => JSON.parse(row.value).model).sort();
    });
    await expect.poll(savedChoices).toEqual(['pane-first', 'pane-second']);
    await page.reload();
    await expect(panes).toHaveCount(2);
    await expect.poll(savedChoices).toEqual(['pane-first', 'pane-second']);
    await page.screenshot({ path: info.outputPath('independent-chat-models.png'), animations: 'disabled' });
    await info.attach('independent-chat-models', { path: info.outputPath('independent-chat-models.png'), contentType: 'image/png' });
});

test('catalog keeps platform identity, honest prices, recent choices and mobile selection', async ({ page }, info) => {
    const models = [
        { id: 'openai/catalog-old', name: 'Catalog old', created: 10, supported_parameters: [], architecture: { input_modalities: ['text'], output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' } },
        { id: 'openai/catalog-small', name: 'Catalog small', created: 20, pricing: { prompt: '0.000000004', completion: '0.000001' } },
        { id: '@openai/catalog-new', name: 'Catalog new (OpenAI key)', created: 30, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
        { id: 'openai/catalog-embed', name: 'Catalog embedding', created: 40, architecture: { input_modalities: ['text'], output_modalities: ['embeddings'] } },
    ].map(m => ({ context_length: 32000, supported_parameters: ['tools', 'reasoning'], ...m }));
    await routeModels(page, models);
    await page.goto(`${chatPage}?workspace=1`);
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible();
    // Workspace tools require a saved thread. Establish one before checking
    // the warning for switching to a model without tool support.
    await send(page, 'journey:complete');
    await expect(page.getByText('Hello from deterministic stream.', { exact: true })).toBeVisible();
    await input.fill('Keep my draft');
    const open = async () => {
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('button', { name: /^Model catalog/ }).click();
    };
    await open();
    const catalog = page.getByRole('dialog', { name: 'Model catalog', exact: true });
    await expect(catalog.getByRole('listitem').first()).toContainText('Catalog new');
    await expect(catalog.getByText('Catalog embedding', { exact: true })).toHaveCount(0);
    await expect(catalog.getByRole('listitem').first()).toContainText('Price unavailable');
    await expect(catalog.locator('[data-model-id="openai/catalog-small"]')).toContainText('$0.004');
    await expect(catalog.getByRole('link', { name: 'Learn more' })).toHaveAttribute('href', /developers.openai.com/);
    await catalog.getByRole('button', { name: 'Details for Catalog new', exact: true }).focus();
    await page.keyboard.press('ArrowDown');
    await expect(catalog.getByRole('button', { name: 'Details for Catalog small', exact: true })).toBeFocused();
    await page.keyboard.press('End');
    await expect(catalog.getByRole('button', { name: 'Details for Catalog old', exact: true })).toBeFocused();
    await page.keyboard.press('Home');
    await expect(catalog.getByRole('button', { name: 'Details for Catalog new', exact: true })).toBeFocused();
    await page.screenshot({ path: info.outputPath('catalog-desktop.png'), animations: 'disabled' });
    await info.attach('catalog-desktop', { path: info.outputPath('catalog-desktop.png'), contentType: 'image/png' });
    await catalog.getByRole('textbox', { name: 'Search models' }).fill('openrouter tools');
    await expect(catalog.getByRole('listitem')).toHaveCount(1);
    await catalog.getByRole('textbox', { name: 'Search models' }).fill('');
    await catalog.locator('[data-model-id="openai/catalog-small"]').getByRole('button', { name: 'Use model', exact: true }).click();
    await expect(catalog).toBeHidden();
    await expect(input).toHaveText('Keep my draft');
    await open();
    await catalog.getByRole('button', { name: /^Recently used/ }).click();
    await expect(catalog.getByRole('listitem')).toHaveCount(1);
    await page.setViewportSize({ width: 390, height: 844 });
    const row = catalog.getByRole('listitem').first();
    await row.getByRole('button', { name: 'Use model', exact: true }).focus();
    await expect(row.getByRole('button', { name: 'Use model', exact: true })).toBeInViewport();
    await page.screenshot({ path: info.outputPath('catalog-mobile.png'), animations: 'disabled' });
    await info.attach('catalog-mobile', { path: info.outputPath('catalog-mobile.png'), contentType: 'image/png' });
    await page.keyboard.press('Enter');
    await expect(catalog).toBeHidden();
    await expect(input).toHaveText('Keep my draft');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Plugins & Connectors', exact: true }).click();
    const tools = page.getByRole('switch', { name: 'Use plugins in this chat' });
    if (await tools.getAttribute('aria-checked') !== 'true') await tools.click();
    await page.getByRole('button', { name: 'Back to chat settings' }).click();
    await page.getByRole('button', { name: /^Model catalog/ }).click();
    await catalog.getByRole('button', { name: /^All models/ }).click();
    await catalog.locator('[data-model-id="openai/catalog-old"]').getByRole('button', { name: 'Use model', exact: true }).click();
    await openComposerWarnings(page);
    await expect(page.getByText(/^Catalog old can’t use plugins\./)).toBeVisible();
    await page.getByRole('button', { name: 'Continue without plugins', exact: true }).click();
    await expect(page.getByText(/^Catalog old can’t use plugins\./)).toHaveCount(0);
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add attachments' }).click();
    await (await chooser).setFiles(fixturePng);
    const warning = page.getByRole('button', { name: 'Attachment compatibility' });
    await expect(warning).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeDisabled();
    await expect(input).toHaveText('Keep my draft');
    await page.screenshot({ path: info.outputPath('catalog-incompatible-attachment.png'), animations: 'disabled' });
    await open();
    await catalog.locator('[data-model-id="@openai/catalog-new"]').getByRole('button', { name: 'Use model', exact: true }).click();
    await expect(warning).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
    await expect(page.locator('.chat-input-attachment-image-container')).toHaveCount(1);
    await expect(input).toHaveText('Keep my draft');
    await page.reload();
    await expect(input).toBeVisible();
    await open();
    await catalog.getByRole('button', { name: /^Recently used/ }).click();
    await expect(catalog.getByRole('listitem')).toHaveCount(3);
    await expect(catalog.getByRole('listitem').first()).toContainText('Catalog new');
});

test('an editor download failure leaves an editable composer that sends plain text', async ({ page }) => {
    let blocked = 0;
    await page.route('**/@tiptap_starter-kit.js*', route => {
        blocked++;
        return route.abort('failed');
    });
    await openChat(page, '?workspace=1&turns=1');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('First version');
    await expect.poll(() => blocked).toBeGreaterThan(0);
    await expect(input).toHaveText('First version');
    const draft = 'Plain text after editor failure';
    await input.fill(draft);
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect.poll(async () => (await turnRequests(page))[0]?.at(-1)?.text).toBe(draft);
});

for (const mobile of [false, true]) {
    test.describe('Assistant passage quotes on ' + (mobile ? 'touch' : 'desktop'), () => {
        test.use({ hasTouch: mobile, isMobile: mobile, viewport: mobile
            ? { width: 390, height: 844 } : { width: 1360, height: 840 } });

        async function startConversation(page: Page, prompt: string) {
            if (!mobile) return send(page, prompt);
            await page.getByRole('textbox', { name: 'Message input' }).fill(prompt);
            await page.getByRole('button', { name: 'Send message' }).tap();
        }

        if (mobile) for (const removed of [false, true]) test(removed
            ? 'Send excludes a removed passage from the provider request'
            : 'Send excludes a selected passage unless Quote was tapped', async ({ page }) => {
            await openChat(page, '?workspace=1&turns=1');
            await startConversation(page, 'Discuss Oaxaca markets.');
            const answer = page.locator('.cm-markdown-assistant').last();
            await expect(answer).toContainText('Oaxaca');
            await expect(page.getByRole('button', { name: 'Stop generation' })).toHaveCount(0);
            const draft = 'Give me three ideas.';
            const input = page.getByRole('textbox', { name: 'Message input' });
            await input.fill(draft);
            await input.blur();
            await answer.evaluate(el => window.getSelection()!.selectAllChildren(el.querySelector('p')!));
            const sendButton = page.getByRole('button', { name: 'Send message' });
            await expect(sendButton).toBeEnabled();
            const quote = page.getByRole('button', { name: 'Quote', exact: true });
            await expect(quote).toBeVisible();
            if (removed) {
                await quote.tap();
                await page.getByRole('button', { name: 'Remove quote 1' }).tap();
            }
            await expect(page.getByRole('region', { name: 'Queued passages' })).toHaveCount(0);
            await sendButton.tap();
            await expect.poll(async () => (await turnRequests(page))[1]?.filter(m => m.role === 'user').at(-1)?.text)
                .toBe(draft);
        });

        test('collects selections into an existing draft before explicit Send', async ({ page }, info) => {
            test.setTimeout(150_000);
            if (mobile) await page.addInitScript(() => localStorage.setItem('theme', 'dark'));
            await openChat(page, '?workspace=1&turns=1');
            const prompt = 'Plan a trip to Oaxaca with time for mountain towns and local markets.';
            await startConversation(page, prompt);
            const answer = page.locator('.cm-markdown-assistant').last();
            await expect(answer).toContainText('local markets');
            await expect(page.getByRole('button', { name: 'Stop generation' })).toHaveCount(0);
            const input = page.getByRole('textbox', { name: 'Message input' });
            const draft = 'Could we fit both into five days?';
            await input.fill(draft);
            if (mobile) {
                await input.blur();
                await page.locator('.chat-composer-shell').last().screenshot({ path: info.outputPath('mobile-default.png'), animations: 'disabled' });
            }
            const queue = page.getByRole('region', { name: 'Queued passages' });
            const passages = ['mountain towns', 'local markets', prompt];
            if (mobile) passages.push('Oaxaca', 'Plan a trip', 'with time', 'markets');
            for (const [index, text] of passages.entries()) {
                await answer.evaluate((el, text) => {
                    const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
                    while (nodes.nextNode()) {
                        const node = nodes.currentNode;
                        const start = node.textContent?.indexOf(text) ?? -1;
                        if (start < 0) continue;
                        const range = document.createRange();
                        range.setStart(node, start);
                        range.setEnd(node, start + text.length);
                        const selection = window.getSelection()!;
                        selection.removeAllRanges();
                        selection.addRange(range);
                        return;
                    }
                    throw new Error('Assistant passage missing');
                }, text);
                const quote = page.getByRole('button', { name: 'Quote', exact: true });
                await expect(quote).toBeVisible();
                if (mobile) {
                    if (!index) await page.screenshot({ path: info.outputPath('mobile-selection.png'), animations: 'disabled' });
                    if (!index) {
                        await input.focus();
                        await expect(input).toBeFocused();
                        // iOS can collapse the DOM selection when the keyboard opens.
                        await page.evaluate(() => document.getSelection()?.removeAllRanges());
                        await expect(quote).toBeVisible();
                        await quote.tap();
                        await expect(input).toBeFocused();
                        await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
                        await expect(page.getByRole('button', { name: 'Stop generation' })).toHaveCount(0);
                    } else {
                        await quote.tap();
                        await expect(page.getByRole('button', { name: 'Quoted', exact: true })).toBeVisible();
                        expect(await page.evaluate(() => getSelection()?.toString())).toBe(text);
                    }
                } else {
                    if (!index) {
                        await quote.hover();
                        const box = (await quote.boundingBox())!;
                        await page.screenshot({ path: info.outputPath('quote-hover.png'),
                            clip: { x: box.x - 20, y: box.y - 12, width: box.width + 160, height: box.height + 50 } });
                    }
                    await quote.click();
                    if (!index) {
                        await page.getByLabel('Optional quote reply').fill('Start here.');
                        await page.screenshot({ path: info.outputPath('desktop-popover.png') });
                        await page.locator('.passage-popover').screenshot({ path: info.outputPath('desktop-detail.png') });
                    }
                    await page.getByRole('button', { name: 'Add to draft' }).click();
                }
                await expect(queue).toContainText(text);
                await expect(input).toHaveText(draft);
            }
            if (!mobile) await page.getByRole('button', { name: 'New split', exact: true }).click();
            await page.setViewportSize(mobile ? { width: 320, height: 568 } : { width: 1024, height: 768 });
            const assertQuoteRowsFit = async () => {
                await expect.poll(() => queue.evaluate(el => {
                    const bounds = el.getBoundingClientRect();
                    return el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll('button')].every(button => {
                        const rect = button.getBoundingClientRect();
                        return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
                    });
                })).toBe(true);
            };
            await assertQuoteRowsFit();
            const longQuote = queue.getByRole('button', { name: prompt, exact: true });
            if (mobile) await longQuote.tap();
            else await longQuote.click();
            await expect(longQuote).toHaveAttribute('aria-expanded', 'true');
            await assertQuoteRowsFit();
            const done = queue.getByRole('button', { name: 'Done', exact: true });
            if (mobile) await done.tap();
            else await done.click();
            if (!mobile) {
                await page.getByRole('tabpanel', { name: 'New chat' }).getByRole('textbox', { name: 'Message input' }).click();
                await page.getByRole('button', { name: 'Close split', exact: true }).click();
            }
            await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1360, height: 840 });
            if (mobile) {
                await expect(queue.getByRole('button', { name: /^Remove quote/ })).toHaveCount(passages.length);
                for (const fraction of [0, 0.5, 1]) {
                    await queue.evaluate((el, position) => { el.scrollTop = position * (el.scrollHeight - el.clientHeight); }, fraction);
                    await expect.poll(() => queue.evaluate(el => [el.hasAttribute('data-more-above'), el.hasAttribute('data-more-below')]))
                        .toEqual([fraction > 0, fraction < 1]);
                    await page.locator('.chat-composer-shell').last().screenshot({ path: info.outputPath('queue-scroll-' + fraction + '.png') });
                }
            }
            if (!mobile) {
                await queue.getByRole('button', { name: 'Edit', exact: true }).click();
                const reply = queue.getByRole('textbox', { name: 'Comment on this passage' });
                await expect(reply).toBeFocused();
                expect(await reply.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe('Start here.'.length);
                await reply.press('End');
                await reply.press('Enter');
                await reply.pressSequentially('Leave a morning for the markets.');
                await expect(queue.getByText('mountain towns', { exact: true })).toHaveCount(1);
                const remove = queue.getByRole('button', { name: 'Remove quote 1' });
                await remove.hover();
                const bounds = (await remove.boundingBox())!;
                expect(bounds.width).toBeCloseTo(bounds.height, 1);
                await page.locator('.chat-composer-shell').last().screenshot({ path: info.outputPath('expanded-reply.png'), animations: 'disabled' });
                await queue.getByRole('button', { name: 'Done', exact: true }).click();
                await expect(reply).toHaveCount(0);
                await expect(queue.getByRole('button', { name: 'Edit', exact: true })).toHaveAttribute('aria-expanded', 'false');
            }
            if (mobile) await input.tap();
            else await input.click();
            await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
            await page.locator('.chat-composer-shell').last().screenshot({ path: info.outputPath('queued-passages.png'), animations: 'disabled' });
            await input.evaluate(el => {
                const selection = window.getSelection()!;
                selection.selectAllChildren(el);
                selection.collapseToEnd();
            });
            await input.press('Enter');
            await expect(page.locator('.cm-text-user')).toHaveCount(1);
            await page.reload();
            await expect(queue).toContainText('mountain towns');
            await expect(queue).toContainText('local markets');
            await expect(input).toContainText(draft);
            const sendButton = page.getByRole('button', { name: 'Send message' });
            if (mobile) await sendButton.tap();
            else await sendButton.click();
            await expect(queue).toHaveCount(0);
            const sent = page.locator('.cm-text-user').last();
            await expect(sent).toContainText('> mountain towns');
            await expect(sent).toContainText('> local markets');
            await expect(sent).toContainText(draft);
            if (!mobile) await expect(sent).toContainText('Start here. Leave a morning for the markets.');
            await expect(page.locator('.cm-text-user')).toHaveCount(2);
        });
    });
}

test.describe('mobile chat navigation', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });

    test('returns home from a thread, hides while typing and opens workspace tools', async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.goto(`${chatPage}?compaction=1&presentation=1`);
        const nav = page.getByRole('navigation', { name: 'Chat navigation' });
        const button = (name: string) => nav.getByRole('button', { name, exact: true });
        const editor = page.getByRole('textbox', { name: 'Message input' });
        const capture = async (name: string) => {
            const path = info.outputPath(`${name}.png`);
            await page.screenshot({ path, animations: 'disabled' });
            await info.attach(name, { path, contentType: 'image/png' });
        };
        await expect(page.locator('.cm-text-user:visible').last()).toBeVisible({ timeout: 45_000 });
        await expect(nav).toBeInViewport();
        const tabBounds = () => nav.locator('button, button > span').evaluateAll(elements => elements.map(element => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return [x, y, width, height].map(Math.round);
        }));
        await expect(button('Chat')).not.toHaveAttribute('aria-current', 'page');
        await capture('thread');
        const threadBounds = await tabBounds();
        await button('Chat').tap();
        await expect(button('Chat')).toHaveAttribute('aria-current', 'page');
        await expect(page.locator('.cm-text-user:visible')).toHaveCount(0);
        const homeBounds = await tabBounds();
        expect(threadBounds).toEqual(homeBounds);
        await editor.tap();
        await editor.fill('Help me plan a weekend on Vancouver Island');
        await expect(nav).toBeHidden();
        await capture('focused');
        await editor.blur();
        await expect(nav).toBeInViewport();
        await button('Chat').tap();
        await expect(editor).toContainText('Vancouver Island');
        await button('Search').tap();
        await expect(page.locator('[data-test="command-palette"]')).toBeVisible();
        await page.keyboard.press('Escape');
        await button('Dashboard').tap();
        await page.getByRole('button', { name: 'Close dashboard' }).tap();
        await button('Plugins').tap();
        await expect(page.locator('.workspace-pane input[aria-label="Search all plugins"]')).toBeInViewport();
        await expect(button('Plugins')).toHaveAttribute('aria-current', 'page');
        await expect.poll(tabBounds).toEqual(homeBounds);
        await button('Search').tap();
        const palette = page.locator('[data-test="command-palette"]');
        await palette.locator('input').first().fill('New document');
        await palette.getByText('New document', { exact: true }).first().tap();
        const documentPane = page.locator('.document-editor-shell:visible');
        await expect(documentPane).toBeVisible();
        await expect(nav).toBeInViewport();
        await expect.poll(tabBounds).toEqual(homeBounds);
        expect((await documentPane.boundingBox())!.y + (await documentPane.boundingBox())!.height)
            .toBeLessThanOrEqual((await nav.boundingBox())!.y + 1);
        await button('Plugins').tap();
        await expect(button('Plugins')).toHaveAttribute('aria-current', 'page');
        await button('Chat').tap();
        await expect(button('Chat')).toHaveAttribute('aria-current', 'page');
        await page.setViewportSize({ width: 1200, height: 850 });
        await expect(nav).toHaveCount(0);
    });
});

for (const [target, loseHistory] of [['chat', false], ['docs', false], ['docs', true]] as const) {
    test(`immediate refresh restores the selected ${target} tab${loseHistory ? ' without history state' : ''}`, async ({ page }) => {
        test.setTimeout(120_000);
        await openPlainChat(page, 'workspace=1&imagehistory=1');
        await expect(page.getByTestId('production-chat-journey')).toBeVisible({ timeout: 45_000 });
        // The shell can appear before the fixture has persisted both items.
        await page.waitForFunction(() => localStorage.getItem('or3:e2e:production-chat-thread')
            && localStorage.getItem('or3:e2e:workspace-document'));
        const ids = await page.evaluate(() => ({
            chat: localStorage.getItem('or3:e2e:production-chat-thread'),
            docs: localStorage.getItem('or3:e2e:workspace-document'),
        }));
        expect(ids.chat && ids.docs).toBeTruthy();
        const source = target === 'chat' ? 'docs' : 'chat';
        const title = { chat: 'Image conversation', docs: 'Workspace evidence' };
        const content = {
            chat: page.getByRole('tabpanel', { name: title.chat }).getByText('It is a single dark pixel.', { exact: true }).filter({ visible: true }),
            docs: page.getByRole('tabpanel', { name: title.docs }).getByText('The saffron decision is to preserve the original source.', { exact: true }).filter({ visible: true }),
        };
        for (const kind of [target, source]) {
            await page.goto(`/${kind}/${ids[kind]}`);
            await expect(content[kind]).toBeVisible({ timeout: 25_000 });
            const welcome = page.getByRole('button', { name: 'Dismiss welcome' });
            if (await welcome.isVisible()) await welcome.click();
        }
        const tab = page.locator('.workspace-tab').filter({ hasText: title[target] });
        await expect(tab).toHaveAttribute('aria-selected', 'false');
        if (loseHistory) {
            // Chromium can drop the pending history entry during a simultaneous router push.
            await page.addInitScript(() => window.history.replaceState(null, ''));
        }
        // Reload inside the renderer. A round trip to the test runner can let the router catch up.
        await tab.evaluate(button => {
            const observer = new MutationObserver(() => {
                if (button.getAttribute('aria-selected') !== 'true') return;
                observer.disconnect();
                location.reload();
            });
            observer.observe(button, { attributes: true, attributeFilter: ['aria-selected'] });
        });
        await Promise.all([page.waitForEvent('domcontentloaded', { timeout: 15_000 }), tab.click()]);
        expect(await page.evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type)).toBe('reload');
        await expect(tab).toHaveAttribute('aria-selected', 'true', { timeout: 15_000 });
        await expect(content[target]).toBeVisible();
        expect(new URL(page.url()).pathname).toBe(`/${target}/${ids[target]}`);
    });
}

test('large paste card inserts literal editable text at the current caret', async ({ page }) => {
    await openPlainChat(page, 'workspace=1');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('beforeafter');
    const text = Array.from({ length: 34 }, (_, i) => [i, '\n\n  <b>literal</b>', ...Array(16).fill('word')].join(' ')).join('\n');
    await input.evaluate((el, block) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', block);
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, text);
    const action = page.getByRole('button', { name: 'Show in text field', exact: true });
    await expect(action).toBeVisible();
    await expect(input).toHaveText('beforeafter');
    await input.press('End');
    for (let i = 0; i < 5; ++i) await input.press('ArrowLeft');
    await action.click();
    await expect(action).toHaveCount(0);
    await expect(input).toHaveText('before' + text + 'after', { useInnerText: true });
    await page.keyboard.type('!');
    await expect(input).toContainText('!after');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect.poll(() => page.evaluate(() =>
        JSON.parse(localStorage.getItem('or3:e2e:plain-requests') ?? '[]').at(-1)?.text.at(-1)
    )).toBe('before' + text + '!after');
});

for (const conflict of [false, true]) {
    test(`New chat from a peer document tab with conflict=${conflict}`, async ({ context, page }) => {
        test.setTimeout(100_000);
        await openPlainChat(page, 'workspace=1&imagehistory=1');
        const id = await (await page.waitForFunction(() => localStorage.getItem('or3:e2e:workspace-document'))).jsonValue();
        const other = await context.newPage();
        try {
            for (const tab of [page, other]) {
                await tab.goto('/docs/' + id);
                await expect(tab.getByRole('textbox', { name: 'Document body' })).toContainText('saffron', { timeout: 25000 });
                const welcome = tab.getByRole('button', { name: 'Dismiss welcome' });
                if (await welcome.isVisible()) await welcome.click();
            }
            const body = other.getByRole('textbox', { name: 'Document body' });
            if (conflict) {
                // Hold B's draft dirty so A wins the save deterministically.
                await other.evaluate(() => {
                    const put = IDBObjectStore.prototype.put;
                    IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
                        if (this.name === 'current_posts') throw new DOMException('Hold B', 'QuotaExceededError');
                        return put.apply(this, args);
                    };
                    window.addEventListener('release-draft', () => { IDBObjectStore.prototype.put = put; }, { once: true });
                });
                await body.fill('Draft in B');
                await expect(other.getByRole('button', { name: 'Retry document save' })).toBeVisible();
            }
            const original = page.getByRole('textbox', { name: 'Document body' });
            await original.fill('Saved in A');
            await expect.poll(() => page.evaluate(async documentId => {
                for (const { name } of await indexedDB.databases()) {
                    if (!name?.startsWith('or3-db')) continue;
                    const db = await new Promise<IDBDatabase>((resolve, reject) => {
                        const request = indexedDB.open(name);
                        request.onsuccess = () => resolve(request.result);
                        request.onerror = () => reject(request.error);
                    });
                    try {
                        if (!db.objectStoreNames.contains('current_posts')) continue;
                        const saved = await new Promise<boolean>((resolve, reject) => {
                            const request = db.transaction('current_posts').objectStore('current_posts').get(documentId!);
                            request.onsuccess = () => resolve(String(request.result?.content).includes('Saved in A'));
                            request.onerror = () => reject(request.error);
                        });
                        if (saved) return true;
                    } finally { db.close(); }
                }
                return false;
            }, id)).toBe(true);
            if (conflict) {
                await other.evaluate(() => window.dispatchEvent(new Event('release-draft')));
                await other.getByRole('button', { name: 'Retry document save' }).click();
                await expect(other.getByText(/another tab or pane/)).toBeVisible();
            }
            await other.locator('.workspace-tab-new').click();
            if (conflict) {
                await expect(other.getByText('Save your edits before leaving', { exact: true })).toBeVisible();
                await expect(body).toContainText('Draft in B');
                const destination = other.locator('.workspace-tab').filter({ hasText: 'New chat' }).last();
                await expect(destination).not.toContainText('Error');
                const popup = other.waitForEvent('popup');
                await other.getByRole('button', { name: 'Save local copy and reload' }).click();
                await expect(body).toContainText('Saved in A');
                await other.getByRole('link', { name: 'Open recovered copy' }).click();
                const copy = await popup;
                await expect(copy.getByRole('textbox', { name: 'Document body' })).toContainText('Draft in B');
                await copy.close();
                await destination.click();
            }
            await expect(other.getByRole('textbox', { name: 'Message input' })).toBeVisible();
        } finally { await other.close(); }
    });
}

test('overflow menu moves focus, activates with Enter and returns focus on Escape', async ({ page }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width: 1080, height: 840 });
    await page.goto('/chat');
    await page.getByRole('button', { name: 'Dismiss welcome' }).click({ timeout: 45000 });
    const tabs = page.locator('.workspace-tab');
    await expect(tabs).toHaveCount(1);
    for (let count = 2; count <= 16; count++) {
        await page.locator('.workspace-tab-new').click();
        await expect(tabs).toHaveCount(count);
    }
    const trigger = page.getByRole('button', { name: 'All tabs (16)', exact: true });
    await trigger.press('Enter');
    const items = page.getByRole('menu', { name: 'All tabs' }).getByRole('menuitem');
    await expect(items.first()).toBeFocused();
    for (const [key, index] of [['ArrowDown', 1], ['End', 15], ['Home', 0], ['ArrowUp', 15]] as const) {
        await page.keyboard.press(key);
        await expect(items.nth(index)).toBeFocused();
    }
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
    await trigger.press('Enter');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
});

test('closing a chat protects an unsent draft until explicit discard', async ({ page }) => {
    await openPlainChat(page, 'workspace=1&imagehistory=1');
    await page.waitForFunction(() => localStorage.getItem('or3:e2e:production-chat-thread'));
    await page.goto('/chat/' + await page.evaluate(() => localStorage.getItem('or3:e2e:production-chat-thread')));
    await expect(page.getByText('It is a single dark pixel.').first()).toBeAttached();
    const welcome = page.getByRole('button', { name: 'Dismiss welcome' });
    if (await welcome.isVisible()) await welcome.click();
    const input = page.getByRole('textbox', { name: 'Message input' });
    const draft = 'UNSENT QA45: protect the silver timetable.';
    await input.fill(draft);
    await expect(input).toHaveText(draft);
    const close = page.locator('.workspace-tab-wrap.is-active [data-tab-close]');
    for (const discard of [false, true]) {
        let question = '';
        page.once('dialog', async dialog => {
            question = dialog.message();
            if (discard) await dialog.accept();
            else await dialog.dismiss();
        });
        await close.click({ timeout: 5000 });
        await expect.poll(() => question).toContain('Discard the unsent draft');
        if (!discard) await expect(input).toHaveText(draft);
    }
    await expect(input).toHaveText('');
});

test('sole blank chat keeps its draft without asking to discard', async ({ page }) => {
    await page.goto('/chat');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await expect(input).toBeVisible();
    const welcome = page.getByRole('button', { name: 'Dismiss welcome' });
    if (await welcome.isVisible()) await welcome.click();
    await input.fill('keep this draft');
    const questions: string[] = [];
    page.on('dialog', async dialog => {
        questions.push(dialog.message());
        await dialog.accept();
    });
    await page.locator('.workspace-tab-wrap.is-active [data-tab-close]').click();
    await expect(input).toHaveText('keep this draft');
    expect(questions).toEqual([]);
});

test('composer drag selection survives release over the left controls', async ({ page }) => {
    await openPlainChat(page, 'workspace=1');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.click();
    await expect(input).toHaveClass(/ProseMirror/);
    for (const control of ['.chat-input-settings-btn', '.chat-input-attachment-btn']) {
        await input.fill('hello friend');
        const start = await input.evaluate(el => {
            const range = document.createRange();
            range.selectNodeContents(el.querySelector('p')!);
            const rect = range.getBoundingClientRect();
            return { x: rect.right + 2, y: rect.top + rect.height / 2 };
        });
        const button = await page.locator(control).boundingBox();
        if (!button) throw new Error('Missing composer control');
        await page.mouse.move(start.x, start.y);
        await page.mouse.down();
        await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2, { steps: 12 });
        await page.mouse.up();
        // Let the editor finish processing the click, including deferred focus.
        await page.evaluate(() => new Promise<void>(resolve =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('hello friend');
        await page.keyboard.type('replacement');
        await expect(input).toHaveText('replacement');
    }
});
