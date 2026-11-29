import { resolve } from 'node:path';
import { expect, test as base, type Page, type Request, type Route, type TestInfo } from '@playwright/test';
import { sseFrame, toolHistoryError, toolResponse } from './fixtures/chat-tool-script';

type Fixture = 'open' | 'keyed' | 'incompatible' | 'outage';
type Counts = { initialize: number; list: number; call: number };
type RequestBody = {
    model: string;
    max_tokens?: number;
    messages: { role: string; content: unknown; tool_calls?: { id: string }[]; tool_call_id?: string }[];
    tools?: { function?: { name: string } }[];
};
type Reply = (route: Route, body: RequestBody) => Promise<void>;

const fixtures = JSON.parse(process.env.CONNECTORS_E2E_FIXTURES ?? '{}') as Record<Fixture, string>;
const key = process.env.CONNECTORS_E2E_KEY ?? '';
const model = '~openai/gpt-luna-latest';
const team = 'Team Notes';
const locked = 'Locked Notes';
const question = 'What did the team decide about Friday’s launch?';
const decision = 'The team decided to launch on Friday at 10 a.m. Pacific with the staged rollout.';
const sourceUrl = 'https://example.com/team-notes/friday-launch';
const toolNames = (body: RequestBody) => body.tools?.flatMap(tool => tool.function ? [tool.function.name] : []) ?? [];
const connectorNames = (body: RequestBody) => toolNames(body).filter(name => name.startsWith('or3_connector_'));
const completion = (text: string, usage?: { prompt_tokens: number; completion_tokens: number }): Reply => route =>
    route.fulfill({ contentType: 'text/event-stream', body: sseFrame({ content: text }, 'stop')
        + (usage ? `data: ${JSON.stringify({ choices: [], usage })}\n\n` : '') + 'data: [DONE]\n\n' });
const call = (name: string, id: string): Reply => route => route.fulfill({
    contentType: 'text/event-stream',
    body: toolResponse([{ name, id, args: JSON.stringify({ query: 'Friday launch' }) }]),
});

const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
const input = (page: Page) => page.getByRole('textbox', { name: 'Message input' });
const dashboard = (page: Page) => page.getByRole('dialog').filter({ has: button(page, 'Close dashboard') });
const row = (page: Page, name: string) => dashboard(page).getByRole('group', { name, exact: true });
const grant = (page: Page, name: string) => page.getByRole('switch', { name: `Use ${name} in this chat`, exact: true });
const replyText = (page: Page, text: string) => page.locator('[data-msg-id]').getByText(text, { exact: true });

const test = base.extend<{ evidence: ReturnType<typeof observe> }>({
    evidence: async ({ page, browser }, use, info) => {
        const observations = observe(page);
        try {
            await use(observations);
        } finally {
            await info.attach('connector-observations', { contentType: 'application/json',
                body: JSON.stringify({ browser: browser.version(), ...observations.receipt }) });
        }
    },
});

function observe(page: Page) {
    const requests: RequestBody[] = [];
    const replies: Reply[] = [];
    const receipt = {
        counts: {} as Record<string, Counts>,
        requests: [] as { model: string; lastRole?: string; toolNames: string[]; maxTokens?: number }[],
        notes: {} as Record<string, unknown>,
        pageErrors: [] as string[],
        providerErrors: [] as string[],
    };
    page.on('pageerror', error => receipt.pageErrors.push(error.message));
    return {
        receipt,
        requests,
        replies,
        async counts(label: string, fixture: Fixture = 'open') {
            const response = await page.request.get(new URL('/counts', fixtures[fixture]).href);
            expect(response.ok()).toBe(true);
            const counts = await response.json() as Counts;
            receipt.counts[label] = counts;
            return counts;
        },
        /** `catalog` replaces the one-model list when a journey needs other models. */
        async launch(catalog?: object[]) {
            await page.route('https://openrouter.ai/**', async route => {
                const path = new URL(route.request().url()).pathname;
                if (path === '/api/v1/models') {
                    await route.fulfill({ json: { data: catalog ?? [{
                        id: model, canonical_slug: model, name: 'Connector fixture model', created: 0,
                        context_length: 100_000, supported_parameters: ['tools'], default_parameters: null,
                        per_request_limits: null, supported_voices: null, endpoints: ['/api/v1/chat/completions'],
                        links: { details: 'https://example.test/model' },
                        architecture: { input_modalities: ['text'], output_modalities: ['text'], modality: 'text->text' },
                        pricing: { prompt: '0.000001', completion: '0.000001' },
                        top_provider: { context_length: 100_000, max_completion_tokens: 4096, is_moderated: false },
                    }], total_count: catalog?.length ?? 1, links: { next: null } } });
                    return;
                }
                if (path === '/api/v1/key' || path === '/api/v1/auth/key') {
                    await route.fulfill({ json: { data: { label: 'Disposable fixture', limit: null, usage: 0, is_free_tier: false } } });
                    return;
                }
                if (path !== '/api/v1/chat/completions') {
                    await route.fulfill({ status: 404, json: { error: { message: 'Unexpected fixture endpoint' } } });
                    return;
                }
                const body = route.request().postDataJSON() as RequestBody;
                requests.push(body);
                receipt.requests.push({ model: body.model, lastRole: body.messages.at(-1)?.role,
                    toolNames: toolNames(body), maxTokens: body.max_tokens });
                const respond = replies.shift();
                const invalid = toolHistoryError(body.messages) ?? (!respond ? 'Unexpected completion request'
                    : route.request().headers().authorization !== 'Bearer sk-or-connectors-e2e-disposable'
                        ? 'Completion omitted the OpenRouter key entered through the UI' : undefined);
                if (invalid || !respond) {
                    receipt.providerErrors.push(invalid ?? 'No fixture reply');
                    await route.fulfill({ status: 400, json: { error: { message: invalid } } });
                    return;
                }
                await respond(route, body);
            });
            await page.goto('/');
            const welcome = page.locator('[data-welcome-card]');
            await welcome.getByRole('button', { name: 'Use an existing API key' }).click();
            await welcome.getByLabel('OpenRouter API key').fill('sk-or-connectors-e2e-disposable');
            await welcome.getByRole('button', { name: 'Save', exact: true }).click();
            await expect(welcome).toBeHidden();
            await expect(input(page)).toBeEditable();
        },
        verify() {
            expect(receipt.pageErrors).toEqual([]);
            expect(receipt.providerErrors).toEqual([]);
            expect(replies).toHaveLength(0);
        },
    };
}

async function openDashboard(page: Page) {
    await button(page, 'Dashboard').click();
    await dashboard(page).getByRole('button', { name: 'Connectors', exact: true }).click();
}

async function closeDashboard(page: Page) {
    await dashboard(page).getByRole('button', { name: 'Close dashboard', exact: true }).click();
    await expect(dashboard(page)).toBeHidden();
}

async function addConnector(page: Page, name: string, fixture: Fixture, sessionKey?: string) {
    const panel = dashboard(page);
    await panel.getByRole('button', { name: /Add a custom connector/ }).click();
    await panel.getByLabel('Name', { exact: true }).fill(name);
    await panel.getByLabel('Web address', { exact: true }).fill(fixtures[fixture]);
    if (sessionKey) await panel.getByLabel('Key (optional)', { exact: true }).fill(sessionKey);
    await panel.getByRole('button', { name: `Test ${name}`, exact: true }).click();
    if (fixture === 'open' || fixture === 'keyed') {
        await expect(panel.getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
        await expect(panel.getByRole('heading', { name: 'What people can use in chat' })).toBeVisible();
        const action = panel.getByRole('checkbox', { name: 'Search notes' });
        await expect(action).not.toBeChecked();
        await action.click();
        await expect(action).toBeChecked();
        await panel.getByRole('button', { name: `Done with ${name}`, exact: true }).click();
        await expect(row(page, name).getByText('Not used yet', { exact: true })).toBeVisible();
    } else {
        await expect(panel.getByRole('alert')).toContainText(fixture === 'incompatible'
            ? 'offers nothing OR3 can use in chat' : `Couldn’t reach ${name}`);
        await panel.getByRole('button', { name: 'Connectors', exact: true }).last().click();
        await expect(row(page, name).getByRole('status').getByText(fixture === 'incompatible'
            ? 'Not usable' : 'Unavailable', { exact: true })).toBeVisible();
    }
}

async function picker(page: Page) {
    await page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
    await button(page, /^Plugins & Connectors/).click();
    await expect(page.getByRole('heading', { name: 'Plugins & Connectors', exact: true })).toBeVisible();
}

async function enable(page: Page, name: string) {
    await picker(page);
    await expect(grant(page, name)).not.toBeChecked();
    await grant(page, name).click();
    await expect(grant(page, name)).toBeChecked();
    await button(page, 'Close chat settings').click();
}

async function send(page: Page, text: string) {
    await input(page).fill(text);
    await button(page, 'Send message').click();
}

async function finished(page: Page, answer: string) {
    await expect(replyText(page, answer)).toBeVisible();
    await expect(button(page, 'Stop generation')).toHaveCount(0);
    await expect(button(page, 'Send message')).toBeVisible();
}

async function currentThread(page: Page) {
    await expect(page).toHaveURL(/\/chat\/[^/?#]+/);
    return page.url();
}

async function screenshot(page: Page, info: TestInfo, name: string) {
    const path = info.outputPath(name + '.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach(name, { path, contentType: 'image/png' });
}

test.use({ trace: 'on', video: 'on', viewport: { width: 1440, height: 960 } });

test('A · per-chat opt-in, one saved source, and execution denial', async ({ page, evidence }, info) => {
    const { requests, replies } = evidence;
    await evidence.launch();
    replies.push(completion('Existing chat saved.'));
    await send(page, 'A chat created before adding Team Notes');
    await finished(page, 'Existing chat saved.');
    const existing = await currentThread(page);
    const existingTab = page.getByRole('tab', { name: /^A chat created before adding Team/ });

    await openDashboard(page);
    await addConnector(page, team, 'open');
    const checked = await evidence.counts('after dashboard Test');
    expect(checked.initialize).toBeGreaterThan(0);
    expect(checked.list).toBeGreaterThan(0);
    expect(checked.call).toBe(0);
    await closeDashboard(page);

    await existingTab.click();
    await expect(page).toHaveURL(existing);
    await expect(replyText(page, 'Existing chat saved.')).toBeVisible();
    await picker(page);
    const plugins = page.getByRole('switch', { name: 'Use plugins in this chat', exact: true });
    await expect(plugins).toBeVisible();
    if (!(await plugins.isChecked())) await plugins.click();
    await expect(plugins).toBeChecked();
    await expect(grant(page, team)).not.toBeChecked();
    await button(page, 'Close chat settings').click();
    replies.push(completion('Existing chat kept Team Notes off.'));
    await send(page, 'Check this existing chat');
    await finished(page, 'Existing chat kept Team Notes off.');
    expect(toolNames(requests.at(-1)!).length).toBeGreaterThan(0);
    expect(connectorNames(requests.at(-1)!)).toEqual([]);

    await button(page, 'New chat').first().click();
    await picker(page);
    await expect(grant(page, team)).not.toBeChecked();
    await button(page, 'Close chat settings').click();
    replies.push(completion('New chat kept Team Notes off.'));
    await send(page, 'Check this new chat');
    await finished(page, 'New chat kept Team Notes off.');
    expect(connectorNames(requests.at(-1)!)).toEqual([]);

    await enable(page, team);
    const optedIn = requests.length;
    replies.push((route, body) => call(connectorNames(body)[0] ?? 'missing_connector', 'friday-read')(route, body),
        completion(decision));
    await send(page, question);
    await finished(page, decision);
    const [tool] = connectorNames(requests[optedIn]!);
    expect(connectorNames(requests[optedIn]!)).toHaveLength(1);
    expect(requests).toHaveLength(optedIn + 2);
    expect(requests[optedIn + 1]!.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'friday-read' });
    expect(JSON.stringify(requests[optedIn + 1]!.messages.at(-1)?.content)).toContain(decision);
    const answerUrl = await currentThread(page);
    const cards = page.locator('[data-tool-card^="or3_connector_"]:visible');
    const source = cards.and(page.getByRole('group', { name: 'Source', exact: true }));
    const open = source.getByRole('link', { name: 'Open Friday launch decision in a new tab', exact: true });
    const excerpt = source.getByText(/Thursday planning notes:.*Stage the rollout/);
    await expect(cards).toHaveCount(1);
    await expect(source).toHaveCount(1);
    await expect(open).toBeHidden();
    await source.locator('summary').filter({ hasText: 'Friday launch decision' }).click();
    await expect(excerpt).toBeVisible();
    await expect(open).toHaveAttribute('href', sourceUrl);
    expect((await evidence.counts('after answer and expansion')).call).toBe(1);
    await open.scrollIntoViewIfNeeded();
    await expect(replyText(page, decision)).toBeInViewport();
    await expect(excerpt).toBeInViewport();
    await screenshot(page, info, 'answer-desktop');
    await page.setViewportSize({ width: 320, height: 850 });
    await open.scrollIntoViewIfNeeded();
    await expect(replyText(page, decision)).toBeInViewport();
    await expect(excerpt).toBeInViewport();
    await expect(open).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await screenshot(page, info, 'answer-320px');
    await page.setViewportSize({ width: 1440, height: 960 });

    await page.reload();
    await expect(page).toHaveURL(answerUrl);
    await expect(replyText(page, decision)).toBeVisible();
    await expect(cards).toHaveCount(1);
    await expect(source).toHaveCount(1);
    if (!(await open.isVisible())) await source.locator('summary').click();
    await expect(open).toHaveAttribute('href', sourceUrl);
    expect((await evidence.counts('after saved chat reload')).call).toBe(1);

    await existingTab.click();
    await expect(page).toHaveURL(existing);
    await expect(replyText(page, 'Existing chat kept Team Notes off.')).toBeVisible();
    const denied = requests.length;
    replies.push(call(tool!, 'disabled-read'), completion('The requested action was denied.'));
    await send(page, 'Try the Team Notes action without enabling it here');
    await finished(page, 'The requested action was denied.');
    expect(requests).toHaveLength(denied + 2);
    expect(requests.slice(denied).map(connectorNames)).toEqual([[], []]);
    const rejection = requests[denied + 1]!.messages.at(-1);
    expect(rejection).toMatchObject({ role: 'tool', tool_call_id: 'disabled-read' });
    expect(JSON.stringify(rejection?.content)).toMatch(/not advertised|disabled/);
    expect((await evidence.counts('after ungranted model call')).call).toBe(1);
    await expect(cards).toHaveCount(0);
    evidence.receipt.notes = { sourceUrl, sourcesBeforeAndAfterReload: 1, rejectedCallResult: rejection?.content };
    evidence.verify();
});

test('B · setup, last used, reconnect, incompatible and temporary states', async ({ page, evidence }) => {
    await evidence.launch();
    await openDashboard(page);
    const before = await evidence.counts('before setup');
    await addConnector(page, team, 'open');
    const teamRow = row(page, team);
    const retest = teamRow.getByRole('button', { name: `Test ${team}`, exact: true });
    await retest.click();
    await expect.poll(async () => (await evidence.counts('after setup and retest')).list).toBe(before.list + 2);
    await expect(retest).toBeEnabled();
    await expect(teamRow.getByText('Ready', { exact: true })).toBeVisible();
    await expect(teamRow.getByText('Not used yet', { exact: true })).toBeVisible();
    const retested = await evidence.counts('after setup and retest');
    expect(retested.list - before.list).toBe(2);
    expect(retested.call).toBe(before.call);
    await button(page, `Disconnect ${team}`).click();
    await expect(teamRow.getByText('Disconnected', { exact: true })).toBeVisible();
    await button(page, `Reconnect ${team}`).click();
    await expect(teamRow.getByText('Ready', { exact: true })).toBeVisible();
    await expect(teamRow.getByText('Not used yet', { exact: true })).toBeVisible();
    const reconnected = await evidence.counts('after reconnect');
    expect(reconnected.list - retested.list).toBe(1);
    expect(reconnected.call).toBe(before.call);

    await addConnector(page, 'Incompatible Notes', 'incompatible');
    await addConnector(page, 'Outage Notes', 'outage');
    await evidence.counts('after incompatible Test', 'incompatible');
    await evidence.counts('after outage Test', 'outage');
    await closeDashboard(page);
    await picker(page);
    await expect(grant(page, team)).toBeEnabled();
    await expect(grant(page, 'Incompatible Notes')).toHaveCount(0);
    await expect(grant(page, 'Outage Notes')).toBeVisible();
    await expect(button(page, 'Try Outage Notes again')).toBeVisible();
    evidence.receipt.notes = { testLastUse: 'Not used yet', reconnect: 'Disconnected → Ready',
        incompatibleInPicker: false, outageInPicker: true };
    evidence.verify();
});

test('C · reload drops the session key and preserves the blocked draft', async ({ page, evidence }) => {
    const { requests, replies } = evidence;
    await evidence.launch();
    await openDashboard(page);
    await addConnector(page, locked, 'keyed', key);
    const checked = await evidence.counts('after authenticated setup', 'keyed');
    expect(checked.list).toBeGreaterThan(0);
    expect(checked.call).toBe(0);
    await closeDashboard(page);
    await enable(page, locked);
    replies.push(completion('The keyed chat is saved.'));
    await send(page, 'Save the chat with Locked Notes enabled');
    await finished(page, 'The keyed chat is saved.');
    const keyedChat = await currentThread(page);
    const keyedTab = page.getByRole('tab', { name: /^Save the chat with Locked/ });
    const [tool] = connectorNames(requests.at(-1)!);
    expect(tool).toBeTruthy();

    await page.reload();
    const notice = page.getByText(`${locked} needs your key again.`, { exact: true }).filter({ visible: true });
    await expect(notice).toBeVisible();
    const beforeBlocked = requests.length;
    const requestsWhileBlocked: string[] = [];
    const recordBlocked = (request: Request) => {
        if (new URL(request.url()).origin === 'https://openrouter.ai') requestsWhileBlocked.push(request.url());
    };
    page.on('request', recordBlocked);
    await send(page, question);
    await expect(input(page)).toHaveText(question);
    await expect(notice).toBeVisible();
    expect(requests).toHaveLength(beforeBlocked);
    expect((await evidence.counts('after blocked send', 'keyed')).call).toBe(0);

    await button(page, 'New chat').first().click();
    await expect(notice).toHaveCount(0);
    page.off('request', recordBlocked);
    expect(requestsWhileBlocked).toEqual([]);
    replies.push(completion('The other chat can still send.'));
    await send(page, 'Send without Locked Notes');
    await finished(page, 'The other chat can still send.');
    expect(requests).toHaveLength(beforeBlocked + 1);
    expect(connectorNames(requests.at(-1)!)).toEqual([]);

    await keyedTab.click();
    await expect(page).toHaveURL(keyedChat);
    await expect(input(page)).toHaveText(question);
    await button(page, `Enter key for ${locked}`).click();
    await page.getByLabel(`Key for ${locked}`, { exact: true }).fill(key);
    await button(page, `Connect ${locked}`).click();
    await expect(grant(page, locked)).toBeChecked();
    await button(page, 'Close chat settings').click();
    await expect(notice).toHaveCount(0);
    await expect(input(page)).toHaveText(question);
    replies.push(call(tool!, 'rekeyed-read'), completion(decision));
    await button(page, 'Send message').click();
    await finished(page, decision);
    expect(requests).toHaveLength(beforeBlocked + 3);
    expect(connectorNames(requests.at(-2)!)).toEqual([tool]);
    expect(JSON.stringify(requests.at(-1)!.messages.at(-1)?.content)).toContain(decision);
    expect((await evidence.counts('after restored keyed send', 'keyed')).call).toBe(1);
    evidence.receipt.notes = { preSendNotice: true, blockedOpenRouterRequests: 0, preservedDraft: question, restoredSend: true };
    evidence.verify();
});

test('D · offline Test and cold reload preserve saved connectors and draft', async ({ page, context, evidence }) => {
    await evidence.launch();
    await openDashboard(page);
    await addConnector(page, team, 'open');
    await closeDashboard(page);
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    const draft = 'Unsent Friday launch follow-up';
    await input(page).fill(draft);
    await input(page).press('Tab');
    await context.setOffline(true);
    expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    const before = await evidence.counts('before offline Test');
    await openDashboard(page);
    await expect(row(page, team)).toBeVisible();
    await button(page, `Test ${team}`).click();
    await expect(row(page, team).getByText('Unavailable', { exact: true })).toBeVisible();
    await expect(row(page, team).getByText(/Couldn’t reach Team Notes/)).toBeVisible();
    expect(await evidence.counts('after offline Test')).toEqual(before);
    await closeDashboard(page);
    await expect(input(page)).toHaveText(draft);

    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.clearBrowserCache');
    await cdp.detach();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(input(page)).toHaveText(draft);
    expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller) && !navigator.onLine)).toBe(true);
    await openDashboard(page);
    await expect(row(page, team)).toBeVisible();
    await expect(row(page, team).getByText('Not usable', { exact: true })).toHaveCount(0);

    await context.setOffline(false);
    await button(page, `Test ${team}`).click();
    await expect.poll(async () => (await evidence.counts('after online Test')).list).toBe(before.list + 1);
    await expect(row(page, team).getByText('Ready', { exact: true })).toBeVisible();
    const after = await evidence.counts('after online Test');
    expect(after.list - before.list).toBe(1);
    expect(after.call).toBe(before.call);
    await closeDashboard(page);
    await expect(input(page)).toHaveText(draft);
    evidence.receipt.notes = { offlineReload: 'service worker with Chromium HTTP cache cleared',
        temporaryWhileOffline: true, retestOnline: 'Ready', preservedDraft: draft };
    evidence.verify();
});

test('Usage · a provider retry after mid-turn revocation saves measured usage', async ({ page, evidence }) => {
    const { requests, replies } = evidence;
    await evidence.launch();
    await openDashboard(page);
    await addConnector(page, team, 'open');
    await closeDashboard(page);
    await enable(page, team);
    const before = await evidence.counts('before mid-turn revocation');

    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const answer = 'Reply completed after connector revocation.';
    const usage = { prompt_tokens: 173, completion_tokens: 19 };
    replies.push(async route => {
        started.resolve();
        await resume.promise;
        await route.fulfill({ status: 402, json: { error: { code: 402, message:
            'This request requires more credits, or fewer max_tokens. You requested up to 4096 tokens, but can only afford 2048.' } } });
    }, completion(answer, usage));
    try {
        await send(page, 'Start a turn with Team Notes enabled');
        await started.promise;
        expect(connectorNames(requests[0]!)).toHaveLength(1);
        await openDashboard(page);
        await button(page, `Disconnect ${team}`).click();
        await expect(row(page, team).getByText('Disconnected', { exact: true })).toBeVisible();
        await closeDashboard(page);
    } finally {
        resume.resolve();
    }
    await finished(page, answer);
    expect(requests).toHaveLength(2);
    expect(connectorNames(requests[1]!)).toEqual([]);
    expect(requests[1]!.max_tokens).toBe(2048);
    expect(await evidence.counts('after provider retry')).toEqual(before);
    await page.reload();
    await expect(replyText(page, answer)).toBeVisible();
    const id = await page.locator('[data-msg-id]').filter({ has: page.getByText(answer, { exact: true }) }).getAttribute('data-msg-id');
    expect(id).toBeTruthy();
    const saved = await page.evaluate(async messageId => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const open = indexedDB.open('or3-db');
            open.onsuccess = () => resolve(open.result);
            open.onerror = () => reject(open.error);
        });
        try {
            return await new Promise<unknown>((resolve, reject) => {
                const read = db.transaction('current_messages').objectStore('current_messages').get(messageId!);
                read.onsuccess = () => resolve(read.result?.data?.usage ?? null);
                read.onerror = () => reject(read.error);
            });
        } finally {
            db.close();
        }
    }, id);
    evidence.receipt.notes.savedReplyUsage = saved;
    expect(saved).toMatchObject(usage);
    evidence.verify();
});

function catalogModel(id: string, name: string, tools: boolean, prompt: string, completion: string) {
    return {
        id, canonical_slug: id, name, created: 0, context_length: 100_000,
        supported_parameters: tools ? ['max_tokens', 'tools'] : ['max_tokens'], default_parameters: null,
        per_request_limits: null, supported_voices: null, endpoints: ['/api/v1/chat/completions'],
        links: { details: 'https://example.test/model' },
        architecture: { input_modalities: ['text'], output_modalities: ['text'], modality: 'text->text' },
        pricing: { prompt, completion },
        top_provider: { context_length: 100_000, max_completion_tokens: 4096, is_moderated: false },
    };
}
const fixtureModel = catalogModel(model, 'Connector fixture model', true, '0.000001', '0.000001');
const quillMini = catalogModel('acme/quill-mini', 'Quill Mini', false, '0.0000002', '0.0000006');
const quillPro = catalogModel('acme/quill-pro', 'Quill Pro', true, '0.000003', '0.000015');
// Closer in price than Quill Pro, but from another maker.
const wrenLite = catalogModel('wren/wren-lite', 'Wren Lite', true, '0.00000025', '0.0000007');
const offerNotice = (page: Page) => page.locator('#chat-input-main [role="status"]').filter({ hasText: 'can’t use' });

/** The chat settings model page: the same choice a person makes, which also becomes the default for new chats. */
async function pickCatalogModel(page: Page, entry: { id: string; name: string }) {
    await page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
    await button(page, /^Model catalog/).click();
    await page.locator(`[data-model-id="${entry.id}"]`).getByRole('button', { name: new RegExp(`^${entry.name}`) }).click();
    await button(page, `Switch to ${entry.name}`).click();
    await expect(button(page, /^Model catalog/)).toBeVisible();
    await button(page, 'Close chat settings').click();
}

/** Desktop and 320px, light and dark, under test-results/connectors-model-offer. */
async function offerScreenshots(page: Page, info: TestInfo, name: string) {
    for (const [width, height, scheme] of [[1440, 960, 'light'], [1440, 960, 'dark'], [320, 850, 'light'], [320, 850, 'dark']] as const) {
        await page.setViewportSize({ width, height });
        await page.emulateMedia({ colorScheme: scheme });
        await expect(offerNotice(page)).toBeInViewport();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        const path = resolve('test-results/connectors-model-offer', `${name}-${width === 320 ? '320px' : 'desktop'}-${scheme}.png`);
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach(`${name}-${width}-${scheme}`, { path, contentType: 'image/png' });
    }
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.emulateMedia({ colorScheme: 'light' });
}

test('Model offer · switch only this chat, disclose the price, keep the draft', async ({ page, evidence }, info) => {
    const { requests, replies } = evidence;
    await evidence.launch([fixtureModel, quillMini, wrenLite, quillPro]);
    replies.push(completion('First chat saved.'));
    await send(page, 'First chat keeps its own model');
    await finished(page, 'First chat saved.');
    const firstUrl = await currentThread(page);
    const firstTab = page.getByRole('tab', { name: /^First chat keeps its own/ });
    await pickCatalogModel(page, wrenLite);

    await openDashboard(page);
    await addConnector(page, team, 'open');
    await closeDashboard(page);
    await button(page, 'New chat').first().click();
    replies.push(completion('Second chat saved.'));
    await send(page, 'Second chat asks Team Notes');
    await finished(page, 'Second chat saved.');
    const secondUrl = await currentThread(page);
    await pickCatalogModel(page, quillMini);
    await enable(page, team);

    const before = requests.length;
    const calls = (await evidence.counts('before model offer')).call;
    await input(page).fill(question);
    const offer = offerNotice(page);
    const use = offer.getByRole('button', { name: 'Use Quill Pro in this chat', exact: true });
    await expect(offer).toHaveAttribute('aria-live', 'polite');
    await expect(offer.locator('p')).toHaveText([
        'Quill Mini can’t use Team Notes. Quill Pro can.',
        'Costs more: $3.00 in and $15.00 out per 1M tokens, instead of $0.20 and $0.60.',
    ]);
    await expect(offer.getByRole('button')).toHaveText(['Use Quill Pro in this chat', 'Continue without Team Notes', 'Choose model']);
    await input(page).press('Enter');
    await expect(use).toBeFocused();
    expect(requests).toHaveLength(before);
    await expect(input(page)).toHaveText(question);
    await offerScreenshots(page, info, 'offer');

    await use.focus();
    await page.keyboard.press('Enter');
    await expect(offer).toHaveCount(0);
    await expect(input(page)).toHaveText(question);
    await expect(input(page)).toBeFocused();
    replies.push((route, body) => call(connectorNames(body)[0] ?? 'missing_connector', 'offer-read')(route, body),
        completion(decision));
    await button(page, 'Send message').click();
    await finished(page, decision);
    expect(requests.slice(before).map(body => body.model)).toEqual([quillPro.id, quillPro.id]);
    expect(connectorNames(requests[before]!)).toHaveLength(1);
    expect(requests[before + 1]!.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'offer-read' });
    expect((await evidence.counts('after model offer answer')).call).toBe(calls + 1);

    await firstTab.click();
    await expect(page).toHaveURL(firstUrl);
    replies.push(completion('First chat kept Wren Lite.'));
    await send(page, 'Is this chat unchanged?');
    await finished(page, 'First chat kept Wren Lite.');
    expect(requests.at(-1)!.model).toBe(wrenLite.id);

    // New chats still start from the last catalog choice, not the offer.
    await button(page, 'New chat').first().click();
    replies.push(completion('New chat started from Quill Mini.'));
    await send(page, 'Which model starts a new chat?');
    await finished(page, 'New chat started from Quill Mini.');
    expect(requests.at(-1)!.model).toBe(quillMini.id);

    await page.getByRole('tab', { name: /^Second chat asks Team/ }).click();
    await expect(page).toHaveURL(secondUrl);
    await page.reload();
    await expect(page).toHaveURL(secondUrl);
    await expect(replyText(page, decision)).toBeVisible();
    replies.push(completion('Still on Quill Pro after reload.'));
    await send(page, 'Still the same model here?');
    await finished(page, 'Still on Quill Pro after reload.');
    expect(requests.at(-1)!.model).toBe(quillPro.id);
    expect(connectorNames(requests.at(-1)!)).toHaveLength(1);
    evidence.receipt.notes = { offered: quillPro.id, otherChat: wrenLite.id, newChatDefault: quillMini.id };
    evidence.verify();
});

test('Model offer · with no compatible model, only continue without', async ({ page, evidence }, info) => {
    const { requests, replies } = evidence;
    await evidence.launch([quillMini]);
    await openDashboard(page);
    await addConnector(page, team, 'open');
    await closeDashboard(page);
    await pickCatalogModel(page, quillMini);
    await enable(page, team);

    const calls = (await evidence.counts('before no-offer send')).call;
    await input(page).fill(question);
    const offer = offerNotice(page);
    await expect(offer.locator('p')).toHaveText(['Quill Mini can’t use Team Notes.']);
    await expect(offer.getByRole('button')).toHaveText(['Continue without Team Notes']);
    await input(page).press('Enter');
    const proceed = offer.getByRole('button', { name: 'Continue without Team Notes', exact: true });
    await expect(proceed).toBeFocused();
    expect(requests).toHaveLength(0);
    await offerScreenshots(page, info, 'no-offer');

    await proceed.click();
    await expect(offer).toHaveCount(0);
    await expect(input(page)).toHaveText(question);
    replies.push(completion('Answered without Team Notes.'));
    await button(page, 'Send message').click();
    await finished(page, 'Answered without Team Notes.');
    expect(requests.map(body => body.model)).toEqual([quillMini.id]);
    expect(toolNames(requests[0]!)).toEqual([]);
    expect((await evidence.counts('after no-offer send')).call).toBe(calls);
    evidence.verify();
});
