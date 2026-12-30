import { openComposerWarnings } from './fixtures/composer-warnings';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { expect, test as base, type Locator, type Page, type Request, type Route, type TestInfo } from '@playwright/test';
import { connectorScreenshots } from './fixtures/connector-status-screenshots';
import { sseFrame, toolHistoryError, toolResponse } from './fixtures/chat-tool-script';

type CalendarFixture = 'calendar' | 'calendar-recovery' | 'calendar-privacy' | 'calendar-race';
type Fixture = 'unlabelled' | 'open' | 'keyed' | 'incompatible' | 'outage' | 'instructions' | 'routing-notes' | 'routing-other' | CalendarFixture;
type Counts = {
    initialize: number; list: number; call: number;
    calendar?: Record<'find_times' | 'check_time' | 'send_invitation' | 'find_invitation', number>;
    bookings?: unknown[];
};
type RequestBody = {
    model: string;
    max_tokens?: number;
    messages: { role: string; content: unknown; tool_calls?: { id: string }[]; tool_call_id?: string }[];
    tools?: { function?: { name: string; description?: string } }[];
};
type Reply = (route: Route, body: RequestBody) => Promise<void>;

/** Permission menus are Nuxt UI selects, not native ones. */
const permissionLabels = { auto: 'Runs automatically', ask: 'Ask first', off: 'Disabled' } as const;
async function choosePermission(select: Locator, mode: keyof typeof permissionLabels) {
    await select.click();
    await select.page().getByRole('option', { name: permissionLabels[mode], exact: true }).click();
    await expect(select).toHaveText(permissionLabels[mode]);
}
/** Whether a permission menu offers running automatically. Opens the menu, then closes it. */
async function expectAutomaticChoice(select: Locator, enabled: boolean) {
    await select.click();
    const choice = select.page().getByRole('option', { name: permissionLabels.auto, exact: true });
    await (enabled ? expect(choice).toBeEnabled() : expect(choice).toBeDisabled());
    await select.page().keyboard.press('Escape');
}
const fixtures = JSON.parse(process.env.CONNECTORS_E2E_FIXTURES ?? '{}') as Record<Fixture, string>;
const key = process.env.CONNECTORS_E2E_KEY ?? '';
const model = '~openai/gpt-luna-latest';
const team = 'Team Notes';
const locked = 'Locked Notes';
const question = 'What did the team decide about Friday’s launch?';
const decision = 'The team decided to launch on Friday at 10 a.m. Pacific with the staged rollout.';
const sourceUrl = 'https://example.com/team-notes/friday-launch';
const routingTool = 'or3_find_or_use';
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
    const decisions: { model: string; authorization?: string; state: { request: string }; questions: Record<string, { criteria: Record<string, string> }> }[] = [];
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
        decisions,
        replies,
        async counts(label: string, fixture: Fixture = 'open') {
            const response = await page.request.get(new URL('/counts', fixtures[fixture]).href);
            expect(response.ok()).toBe(true);
            const counts = await response.json() as Counts;
            receipt.counts[label] = counts;
            return counts;
        },
        /** `catalog` replaces the one-model list when a journey needs other models. */
        async launch(catalog?: object[], useProductDefaults = false) {
            // Other journeys exercise the native-schema path with the user's saved opt-out.
            if (!useProductDefaults) await page.addInitScript(() => {
                if (sessionStorage.getItem('connector-fixture-preferences')) return;
                localStorage.setItem('or3.ai.settings.v1', JSON.stringify({
                    defaultToolsEnabled: false, experimentalToolRouting: false,
                }));
                sessionStorage.setItem('connector-fixture-preferences', 'saved');
            });
            await page.route('https://openrouter.ai/**', async route => {
                const path = new URL(route.request().url()).pathname;
                if (path === '/api/v1/models') {
                    if (new URL(route.request().url()).searchParams.get('output_modalities') === 'decisions') {
                        await route.fulfill({ json: { data: [{ id: 'perplexity/pplx-decider-v1.3:free', name: 'Perplexity Decider V1.3 Free',
                            endpoints: ['/api/alpha/decisions'] }] } });
                        return;
                    }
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
                if (path === '/api/alpha/decisions') {
                    const body = route.request().postDataJSON() as Omit<(typeof decisions)[number], 'authorization'>;
                    decisions.push({ ...body, authorization: route.request().headers().authorization });
                    const criteria = body.questions.connector!.criteria;
                    const choice = body.state.request.includes('Friday') ? Object.keys(criteria).find(key => criteria[key]!.includes('Team Notes')) ?? 'none' : 'none';
                    await route.fulfill({ json: { model: body.model, usage: { input_tokens: 12, output_tokens: 1 },
                        answers: { connector: { type: 'choice', choice, probabilities: Object.fromEntries(Object.keys(criteria).map(key => [key, key === choice ? 1 : 0])) } } } });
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

/** Fills the add form the way a person does: details, sign-in choice, trust, then Connect. */
async function connectDraft(page: Page, name: string, url: string, sessionKey?: string) {
    const panel = dashboard(page);
    await panel.getByRole('button', { name: /Add a custom connector/ }).click();
    await panel.getByLabel('Name', { exact: true }).fill(name);
    await panel.getByLabel('Web address', { exact: true }).fill(url);
    if (sessionKey) {
        await panel.getByText('Use a key', { exact: true }).click();
        await panel.getByLabel('Key', { exact: true }).fill(sessionKey);
    }
    await panel.getByLabel('I trust this service', { exact: true }).check();
    await panel.getByRole('button', { name: `Connect ${name}`, exact: true }).click();
}

async function addConnector(page: Page, name: string, fixture: Fixture, sessionKey?: string) {
    const panel = dashboard(page);
    await connectDraft(page, name, fixtures[fixture], sessionKey);
    if (fixture === 'open' || fixture === 'keyed' || fixture === 'unlabelled' || fixture === 'instructions' || fixture.startsWith('routing-')) {
        // A passing connect opens its settings with every read turned on. An action the service doesn't label
        // as read-only asks first until someone allows it; these tests allow it so later steps run unattended.
        await expect(row(page, name).getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
        const search = row(page, name).getByRole('combobox', { name: 'Search notes' });
        if (fixture === 'unlabelled' || fixture === 'routing-other') {
            await expect(search).toHaveText('Ask first');
            await choosePermission(search, 'auto');
        } else await expect(search).toHaveText('Runs automatically');
        await expect(row(page, name).getByText('Not used yet', { exact: true })).toBeVisible();
        await button(page, 'Back to Connectors').click();
        await expect(row(page, name).getByRole('button', { name: `Configure ${name}`, exact: true })).toBeVisible();
    } else {
        await expect(panel.getByRole('alert')).toContainText(fixture === 'incompatible'
            ? 'offers nothing OR3 can use in chat' : `Couldn’t reach ${name}`);
        await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(row(page, name).getByRole('status').getByText(fixture === 'incompatible'
            ? 'Not usable' : 'Unavailable', { exact: true })).toBeVisible();
    }
}

/** On the list, Test lives in each connector's menu. */
async function testFromList(page: Page, name: string) {
    await dashboard(page).getByRole('button', { name: `More for ${name}`, exact: true }).click();
    await page.getByRole('menuitem', { name: 'Test', exact: true }).click();
}

async function picker(page: Page) {
    await page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
    const link = button(page, /^Plugins & Connectors/);
    const heading = page.getByRole('heading', { name: 'Plugins & Connectors', exact: true });
    await expect(link.or(heading).first()).toBeVisible();
    if (await link.isVisible()) await link.click();
    await expect(heading).toBeVisible();
}

async function enable(page: Page, name: string) {
    await picker(page);
    const toggle = grant(page, name);
    await expect(toggle).toBeEnabled();
    if (await toggle.isChecked()) {
        await toggle.click();
        await expect(toggle).not.toBeChecked();
    }
    await toggle.click();
    await expect(toggle).toBeChecked();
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

test.use({ viewport: { width: 1440, height: 960 } });

test('New chats offer ready connectors and can suspend plugins and connectors independently', async ({ page, evidence }, info) => {
    await evidence.launch(undefined, true);
    await openDashboard(page);
    await addConnector(page, team, 'open');
    await closeDashboard(page);

    const plugins = page.getByRole('switch', { name: 'Use plugins in this chat', exact: true });
    const connectors = page.getByRole('switch', { name: 'Use connectors in this chat', exact: true });
    const master = page.getByRole('switch', { name: 'Use plugins and connectors in this chat', exact: true });
    const close = () => button(page, 'Close chat settings').click();
    async function sendWithTools(text: string, expectedPlugins: boolean, expectedConnectors: boolean) {
        evidence.replies.push(async (route, body) => {
            expect(toolNames(body).includes(routingTool)).toBe(expectedPlugins || expectedConnectors);
            expect(connectorNames(body)).toHaveLength(expectedConnectors ? 1 : 0);
            return completion(text + ' acknowledged.')(route, body);
        });
        await send(page, text);
        await finished(page, text + ' acknowledged.');
    }

    await picker(page);
    await expect(plugins).toBeChecked();
    await expect(connectors).toBeChecked();
    await expect(grant(page, team)).toBeChecked();
    await close();
    evidence.replies.push(async (route, body) => {
        expect(toolNames(body)).toContain(routingTool);
        const names = connectorNames(body);
        expect(names).toHaveLength(1);
        return call(names[0]!, 'default-connector')(route, body);
    }, completion('Default connector action completed.'));
    await send(page, 'Search Team Notes for the Friday launch.');
    await finished(page, 'Default connector action completed.');
    expect(await evidence.counts('default connector action')).toMatchObject({ call: 1 });

    await picker(page);
    await connectors.click();
    await expect(connectors).not.toBeChecked();
    await expect(plugins).toBeChecked();
    await close();
    await sendWithTools('Only plugins', true, false);

    await picker(page);
    await plugins.click();
    await connectors.click();
    await expect(plugins).not.toBeChecked();
    await expect(connectors).toBeChecked();
    await close();
    await sendWithTools('Only connectors', false, true);

    await page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(master).toBeChecked();
    await screenshot(page, info, 'chat-tools-master-switch');
    await master.click();
    await expect(master).not.toBeChecked();
    await expect(button(page, 'Plugins & Connectors')).toBeVisible();
    await close();
    await page.reload();
    await sendWithTools('Everything off', false, false);
    await page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(master).not.toBeChecked();
    await master.click();
    await expect(master).toBeChecked();
    await close();
    await sendWithTools('Both restored', true, true);

    await openDashboard(page);
    const connectorDefault = dashboard(page).getByRole('switch', { name: 'Enable connectors by default' });
    await expect(connectorDefault).toBeChecked();
    await connectorDefault.click();
    await expect(connectorDefault).not.toBeChecked();
    await dashboard(page).getByRole('button', { name: 'Settings', exact: true }).click();
    await dashboard(page).getByRole('button', { name: /^AI Settings/ }).click();
    await expect(connectorDefault).not.toBeChecked();
    const pluginDefault = dashboard(page).getByRole('switch', { name: 'Enable plugins by default' });
    await expect(pluginDefault).toBeChecked();
    await pluginDefault.click();
    await expect(pluginDefault).not.toBeChecked();
    await closeDashboard(page);

    await button(page, 'New chat').first().click();
    await picker(page);
    await expect(plugins).not.toBeChecked();
    await expect(connectors).not.toBeChecked();
    await close();
    await sendWithTools('New defaults disabled', false, false);
    evidence.verify();
});

test('Experimental routing ranks large catalogs, describes schemas and keeps tool prompts stable', async ({ page, evidence }, info) => {
    test.setTimeout(60_000);
    await evidence.launch();
    await openDashboard(page);
    await addConnector(page, team, 'routing-notes');
    await addConnector(page, locked, 'routing-other');
    await addConnector(page, 'Small Notes', 'open');
    await dashboard(page).getByRole('button', { name: 'Settings', exact: true }).click();
    await dashboard(page).getByRole('button', { name: /^AI Settings/ }).click();
    await dashboard(page).getByRole('button', { name: /Decision model/ }).click();
    const modelSelector = dashboard(page).getByRole('button', { name: 'Model', exact: true });
    await modelSelector.click();
    await page.getByRole('option', { name: 'Perplexity Decider V1.3 Free' }).click();
    await expect(modelSelector).toContainText('Perplexity Decider V1.3 Free');
    await dashboard(page).getByRole('button', { name: 'Settings', exact: true }).click();
    await dashboard(page).getByRole('button', { name: 'Experimental', exact: true }).click();
    const toggle = dashboard(page).getByRole('switch', { name: 'Smart tool selection' });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await screenshot(page, info, 'experimental-connector-routing');
    await closeDashboard(page);
    await picker(page);
    await expect(grant(page, team)).toBeChecked();
    await expect(grant(page, locked)).toBeChecked();
    await grant(page, 'Small Notes').click();
    await expect(grant(page, 'Small Notes')).not.toBeChecked();
    await button(page, 'Close chat settings').click();

    evidence.replies.push(completion('Hello from the fixture.'));
    await send(page, 'Hello!');
    await finished(page, 'Hello from the fixture.');
    expect(evidence.decisions).toHaveLength(0);

    const firstToolRequest = evidence.requests.length;
    let notesAction = '';
    const brokerCall = (id: string, args: object): Reply => route => route.fulfill({ contentType: 'text/event-stream',
        body: toolResponse([{ name: routingTool, id, args: JSON.stringify(args) }]) });
    evidence.replies.push(async (route, body) => {
        notesAction = /or3_connector_[\w-]+/.exec(JSON.stringify(body.messages.at(-1)))?.[0] ?? '';
        expect(notesAction).toBeTruthy();
        const prompt = JSON.stringify(body.messages.at(-1)?.content);
        expect(prompt).toContain('query: string');
        expect(prompt).not.toContain('Search terms. Search terms.');
        return brokerCall('describe-friday', { action: 'describe', name: notesAction })(route, body);
    }, async (route, body) => {
        const content = JSON.stringify(body.messages.at(-1)?.content);
        expect(content).toContain('Search terms. Search terms.');
        return brokerCall('read-friday', { action: 'call', name: notesAction, arguments: { query: 'Friday launch' } })(route, body);
    }, completion('Friday notes found.'));
    await send(page, 'Search Team Notes for the Friday decision.');
    await finished(page, 'Friday notes found.');
    await expect(replyText(page, 'Searched Team Notes')).toBeVisible();
    expect(evidence.decisions[0]).toMatchObject({ model: 'perplexity/pplx-decider-v1.3:free', authorization: 'Bearer sk-or-connectors-e2e-disposable' });
    expect(await evidence.counts('after decider call', 'routing-notes')).toMatchObject({ call: 1 });
    const opening = evidence.requests[firstToolRequest]!;
    const openingTools = opening.tools;
    expect(toolNames(opening)).toContain(routingTool);
    expect(connectorNames(opening)).toEqual([]);
    expect(Object.values(evidence.decisions[0]!.questions.connector!.criteria).some(value => value.includes('Search notes'))).toBe(true);

    await page.reload();
    await expect(replyText(page, 'Searched Team Notes')).toBeVisible();
    evidence.replies.push(brokerCall('read-again', { action: 'call', name: notesAction, arguments: { query: 'Friday launch' } }),
        completion('Same notes found.'));
    const followUpIndex = evidence.requests.length;
    await send(page, 'Look for the Friday decision again.');
    await finished(page, 'Same notes found.');
    const followUp = evidence.requests[followUpIndex]!;
    const oldUser = followUp.messages.find(message => message.role === 'user' && JSON.stringify(message.content).includes('Friday decision'));
    expect(oldUser).toEqual(opening.messages.findLast(message => message.role === 'user'));
    expect(followUp.tools).toEqual(openingTools);
    expect(JSON.stringify(followUp.messages.at(-1))).not.toContain(notesAction);

    evidence.replies.push(brokerCall('wrong-category-match', { action: 'find', category: locked, query: 'seismometer' }), async (route, body) => {
        expect(JSON.stringify(body.messages.at(-1)?.content)).toContain('No matching action');
        return brokerCall('find-locked', { action: 'find', category: locked, query: 'search notes' })(route, body);
    }, async (route, body) => {
        const content = JSON.stringify(body.messages.at(-1)?.content);
        const found = /or3_connector_[\w-]+/.exec(content)?.[0];
        expect(found).toBeTruthy();
        expect(found).not.toBe(notesAction);
        expect(content).toContain('query: string');
        expect(content).not.toContain('additionalProperties');
        return brokerCall('read-locked', { action: 'call', name: found, arguments: { query: 'launch' } })(route, body);
    }, completion('Locked notes found.'));
    await send(page, 'Look in Locked Notes for the launch.');
    await finished(page, 'Locked notes found.');
    await expect(replyText(page, 'Searched Locked Notes')).toBeVisible();
    await expect(page.getByText(routingTool, { exact: false })).toHaveCount(0);
    expect(evidence.requests.every(body => JSON.stringify(body.tools) === JSON.stringify(openingTools))).toBe(true);
    expect(await evidence.counts('after category lookup', 'routing-other')).toMatchObject({ call: 1 });

    await picker(page);
    await grant(page, team).click();
    await expect(grant(page, team)).not.toBeChecked();
    await button(page, 'Close chat settings').click();
    evidence.replies.push(brokerCall('revoked-description', { action: 'describe', name: notesAction }), async (route, body) => {
        expect(JSON.stringify(body.messages.at(-1)?.content)).toContain('That action is unavailable');
        return brokerCall('revoked-notes', { action: 'call', name: notesAction, arguments: { query: 'Friday launch' } })(route, body);
    }, async (route, body) => {
        expect(JSON.stringify(body.messages.at(-1)?.content)).toContain('That action is unavailable');
        return completion('Team Notes is turned off.')(route, body);
    });
    await send(page, 'Repeat the earlier search.');
    await finished(page, 'Team Notes is turned off.');
    expect(await evidence.counts('after revoking a remembered action', 'routing-notes')).toMatchObject({ call: 2 });

    await picker(page);
    await grant(page, locked).click();
    await grant(page, 'Small Notes').click();
    await button(page, 'Close chat settings').click();
    evidence.replies.push(async (route, body) => {
        const names = connectorNames(body);
        expect(names).toHaveLength(1);
        return call(names[0]!, 'small-notes')(route, body);
    }, completion('Small catalog handled directly.'));
    await send(page, 'Search Small Notes.');
    await finished(page, 'Small catalog handled directly.');
    await expect(replyText(page, 'Searched Small Notes')).toBeVisible();
    evidence.verify();
});

test('Smart tool routing preserves the live tool prompt after reload', async ({ page, evidence }) => {
    test.setTimeout(60_000);
    await evidence.launch();
    await openDashboard(page);
    await dashboard(page).getByRole('button', { name: 'Settings', exact: true }).click();
    await dashboard(page).getByRole('button', { name: 'Experimental', exact: true }).click();
    const routing = dashboard(page).getByRole('switch', { name: 'Smart tool selection' });
    await routing.click();
    await expect(routing).toBeChecked();
    await closeDashboard(page);
    await picker(page);
    const plugins = page.getByRole('switch', { name: 'Use plugins in this chat' });
    if (!await plugins.isChecked()) await plugins.click();
    await expect(plugins).toBeChecked();
    await expect(page.getByRole('button', { name: /^Appearance/ })).toBeVisible();
    await button(page, 'Close chat settings').click();
    const call = (id: string, args: object): Reply => route => route.fulfill({ contentType: 'text/event-stream',
        body: toolResponse([{ name: routingTool, id, args: JSON.stringify(args) }]) });
    const inspect = { action: 'call', name: 'get_appearance', arguments: {} };
    const find = { action: 'find', category: 'Appearance', query: 'read active theme' };
    evidence.replies.push(async (route, body) => {
        expect(toolNames(body)).toContain(routingTool);
        expect(toolNames(body)).not.toContain('get_appearance');
        expect(JSON.stringify(body.messages.at(-1))).not.toContain('get_appearance');
        return call('appearance-premature', inspect)(route, body);
    }, async (route, body) => {
        expect(JSON.stringify(body.messages.at(-1)?.content)).toContain('That action is unavailable');
        return call('appearance-find', find)(route, body);
    }, async (route, body) => {
        expect(JSON.stringify(body.messages.at(-1)?.content)).toContain('get_appearance');
        return route.fulfill({ contentType: 'text/event-stream', body: toolResponse([
            { name: routingTool, id: 'appearance-find-again', args: JSON.stringify(find) },
            { name: routingTool, id: 'appearance-inspect', args: JSON.stringify(inspect) },
        ]) });
    }, async (route, body) => {
        expect(body.messages.slice(-3).map(message =>
            message.tool_calls?.map(call => call.id) ?? message.tool_call_id
        )).toEqual([['appearance-inspect', 'appearance-find-again'], 'appearance-inspect', 'appearance-find-again']);
        return completion('Appearance checked.')(route, body);
    });
    await send(page, 'What theme am I using?');
    await finished(page, 'Appearance checked.');
    const warm = evidence.requests.at(-1)!;
    await page.reload();
    await expect(replyText(page, 'Appearance checked.')).toBeVisible();
    evidence.replies.push(completion('You’re welcome.'));
    await send(page, 'Thanks!');
    await finished(page, 'You’re welcome.');
    const followUp = evidence.requests.at(-1)!;
    const replay = followUp.messages.slice(0, warm.messages.length);
    evidence.receipt.notes = {
        liveBatches: warm.messages.flatMap(message => message.tool_calls ? [message.tool_calls.map(call => call.id)] : []),
        reloadedBatches: replay.flatMap(message => message.tool_calls ? [message.tool_calls.map(call => call.id)] : []),
        cachedPrefixMatched: isDeepStrictEqual(replay, warm.messages),
    };
    expect(replay).toEqual(warm.messages);
    expect(followUp.messages.slice(warm.messages.length).map(message => message.role)).toEqual(['assistant', 'user']);
    expect(followUp.tools).toEqual(warm.tools);
    expect(evidence.requests).toHaveLength(5);

    evidence.replies.push(call('appearance-again', inspect), async (route, body) => {
        expect(JSON.stringify(body.messages.at(-1)?.content)).toContain('mode');
        return completion('Appearance checked again.')(route, body);
    });
    await send(page, 'Check my theme again.');
    await finished(page, 'Appearance checked again.');
    expect(evidence.requests.every(body => JSON.stringify(body.tools) === JSON.stringify(evidence.requests[0]!.tools))).toBe(true);
    await expect(page.getByText(routingTool, { exact: false })).toHaveCount(0);
    evidence.verify();
});

test('Tool round limit is unlimited by default and an optional dashboard cap survives reload', async ({ page, evidence }) => {
    test.setTimeout(60_000);
    await evidence.launch();
    await picker(page);
    const plugins = page.getByRole('switch', { name: 'Use plugins in this chat' });
    if (!await plugins.isChecked()) await plugins.click();
    await expect(plugins).toBeChecked();
    await button(page, 'Close chat settings').click();

    const inspect = (id: string): Reply => (route, body) => {
        expect(toolNames(body)).toContain('get_appearance');
        return route.fulfill({ contentType: 'text/event-stream', body: toolResponse([{ name: 'get_appearance', id, args: '{}' }]) });
    };
    evidence.replies.push(...Array.from({ length: 11 }, (_, index) => inspect('inspect-long-' + index)),
        completion('Finished all eleven rounds.'));
    await send(page, 'Inspect the theme through eleven sequential checks.');
    await finished(page, 'Finished all eleven rounds.');

    const openLimit = async () => {
        await openDashboard(page);
        await dashboard(page).getByRole('button', { name: 'Settings', exact: true }).click();
        await dashboard(page).getByRole('button', { name: /^AI Settings/ }).click();
        await dashboard(page).getByRole('button', { name: /Tool round limit/ }).click();
    };
    await openLimit();
    const limit = dashboard(page).getByRole('textbox', { name: 'Tool round limit' });
    await expect(limit).toHaveValue('');
    await limit.fill('2');
    await dashboard(page).getByRole('button', { name: 'Save limit' }).click();
    await expect(limit).toHaveValue('2');
    await closeDashboard(page);
    await page.reload();
    await expect(replyText(page, 'Finished all eleven rounds.')).toBeVisible();
    await openLimit();
    await expect(limit).toHaveValue('2');
    await closeDashboard(page);

    const before = evidence.requests.length;
    evidence.replies.push(inspect('inspect-capped-1'), inspect('inspect-capped-2'));
    await send(page, 'Run the theme checks again.');
    await expect(page.getByRole('alert', { name: 'Response failed' })).toBeVisible();
    expect(evidence.requests.length - before).toBe(2);
    evidence.verify();
});

test('Permissions · live anonymous DeepWiki discovery', async ({ page, evidence }) => {
    test.skip(process.env.OR3_CONNECTORS_LIVE_DEEPWIKI !== 'true', 'Requires public network access.');
    const service = 'DeepWiki';
    await evidence.launch();
    await openDashboard(page);
    await connectDraft(page, service, 'https://mcp.deepwiki.com/mcp');
    await expect(row(page, service).getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
    const choices = row(page, service).getByRole('combobox');
    await expect(choices).toHaveCount(3);
    for (const choice of await choices.all()) await expect(choice).toHaveText('Runs automatically');
    evidence.verify();
});

test('Permissions · unlabelled actions ask first until allowed and approval resumes the same reply', async ({ page, evidence }) => {
    const service = 'Draft Notes';
    await evidence.launch();
    await openDashboard(page);
    await addConnector(page, service, 'unlabelled');
    await closeDashboard(page);
    await enable(page, service);
    const request = (id: string): Reply => (route, body) => {
        const search = body.tools?.find(tool => tool.function?.description?.includes('Search Team Notes'));
        expect(search?.function?.name).toBeTruthy();
        if (id === 'allow-once') return route.fulfill({
            contentType: 'text/event-stream',
            body: sseFrame({ content: 'I’ll check the notes first. ' }) + toolResponse([
                { name: search!.function!.name, id, args: JSON.stringify({ query: 'Friday launch' }) },
            ]),
        });
        return call(search!.function!.name, id)(route, body);
    };
    const before = (await evidence.counts('before approval', 'unlabelled')).call;
    const assertToolResult = (expected: string, answer: string): Reply => async (route, body) => {
        const result = body.messages.at(-1);
        expect(result?.role).toBe('tool');
        expect(JSON.stringify(result?.content)).toContain(expected);
        await completion(answer)(route, body);
    };
    const answer = 'The notes say to ship Friday at 10 a.m.';
    evidence.replies.push(request('default-auto'), assertToolResult('Ship Friday', answer));
    await send(page, 'Find the Friday launch notes automatically.');
    await finished(page, answer);
    await expect(button(page, 'Allow once')).toHaveCount(0);
    expect((await evidence.counts('after default automatic action', 'unlabelled')).call).toBe(before + 1);

    await openDashboard(page);
    await button(page, 'Configure Draft Notes').click();
    const searchMode = row(page, service).getByRole('combobox', { name: 'Search notes' });
    await choosePermission(searchMode, 'ask');
    for (const name of ['Create a public post', 'Buy credits', 'Erase records', 'Pay invoice']) {
        const permission = row(page, service).getByRole('combobox', { name, exact: true });
        await expect(permission).toHaveText('Ask first');
        // High-impact actions ask first by default and can still be set to run automatically.
        await expectAutomaticChoice(permission, true);
    }
    await expect(row(page, service).getByRole('combobox', { name: 'List orders' })).toHaveText('Ask first');
    await closeDashboard(page);

    const allowedAnswer = 'I found the launch time in the approved search.';
    const initialRequests = evidence.requests.length;
    evidence.replies.push(request('allow-once'), assertToolResult('Ship Friday', allowedAnswer));
    await send(page, 'Look up the Friday launch.');
    await expect(button(page, 'Allow once')).toBeEnabled();
    await expect(button(page, 'Stop generation')).toBeVisible();
    await expect(page.getByText('Friday launch', { exact: true })).toBeVisible();
    expect(evidence.requests).toHaveLength(initialRequests + 1);
    expect((await evidence.counts('while waiting', 'unlabelled')).call).toBe(before + 1);
    const reply = page.locator('[data-msg-id]').filter({ has: button(page, 'Allow once') });
    await expect(reply).toContainText(/I’ll check the notes first\..*Allow once/s);
    const approvedReplyId = await reply.getAttribute('data-msg-id');
    await button(page, 'Allow once').click();
    await finished(page, allowedAnswer);
    const approvedReply = page.locator(`[data-msg-id="${approvedReplyId}"]`);
    const orderedText = /I’ll check the notes first\..*Searched Draft Notes.*I found the launch time in the approved search\./s;
    await expect(approvedReply).toContainText(orderedText);
    const source = approvedReply.locator('.connector-source summary');
    await expect(source).toBeVisible();
    await source.click();
    await expect(page.getByRole('link', { name: /Open .* in a new tab/ })).toBeVisible();
    const afterOnce = await evidence.counts('after allow once', 'unlabelled');
    expect(afterOnce.call).toBe(before + 2);
    await page.reload();
    await expect(approvedReply).toContainText(orderedText);
    await expect(source).toHaveCount(1);
    expect(await evidence.counts('after inline tool reload', 'unlabelled')).toEqual(afterOnce);

    const declinedAnswer = 'I left the service alone because you declined.';
    evidence.replies.push(request('decline'), assertToolResult('You declined this action.', declinedAnswer));
    await send(page, 'Search again.');
    await expect(button(page, 'Deny')).toBeEnabled();
    await button(page, 'Deny').click();
    await finished(page, declinedAnswer);
    expect(await evidence.counts('after decline', 'unlabelled')).toEqual(afterOnce);

    evidence.replies.push(request('reload-pending'));
    await send(page, 'Start a search and leave before approving.');
    await expect(button(page, 'Allow once')).toBeEnabled();
    await page.reload();
    await expect(replyText(page, 'This request expired. Ask again to start a new request.')).toBeVisible();
    await expect(button(page, 'Allow once')).toHaveCount(0);
    expect(await evidence.counts('after reloading a pending approval', 'unlabelled')).toEqual(afterOnce);

    const unknown = replyText(page, 'The outcome is unknown. Check what happened in the connected service before trying again.');
    for (const interruption of ['stop', 'reload']) {
        const received = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const holdResponse = async (route: Route) => {
            if (route.request().method() !== 'POST' || route.request().postDataJSON()?.method !== 'tools/call')
                return route.continue();
            const response = await route.fetch();
            expect(response.ok()).toBe(true);
            await response.dispose();
            received.resolve();
            await release.promise;
            await route.abort('failed').catch(() => undefined);
        };
        await page.route(fixtures.unlabelled, holdResponse);
        try {
            evidence.replies.push(request('approved-' + interruption));
            await send(page, 'Look up the notes and ' + interruption + ' after dispatch.');
            await button(page, 'Allow once').click();
            await received.promise;
            if (interruption === 'stop') await button(page, 'Stop generation').click();
            else await page.reload();
            await expect(unknown).toHaveCount(interruption === 'stop' ? 1 : 2);
            await expect(replyText(page, 'This request expired. Ask again to start a new request.')).toHaveCount(1);
        } finally {
            release.resolve();
            await page.unroute(fixtures.unlabelled, holdResponse);
        }
    }
    expect((await evidence.counts('after interrupting two dispatched calls', 'unlabelled')).call).toBe(before + 4);

    const alwaysAnswer = 'I found the notes and will remember your choice.';
    evidence.replies.push(request('always'), assertToolResult('Ship Friday', alwaysAnswer));
    await send(page, 'Try another search.');
    await expect(button(page, 'Always allow')).toBeEnabled();
    await button(page, 'Always allow').click();
    await finished(page, alwaysAnswer);
    await openDashboard(page);
    await button(page, 'Configure Draft Notes').click();
    await expect(searchMode).toHaveText('Runs automatically');
    await closeDashboard(page);
    expect((await evidence.counts('after always allow', 'unlabelled')).call).toBe(before + 5);

    await page.route(fixtures.unlabelled, async route => {
        if (route.request().method() !== 'POST' || route.request().postDataJSON()?.method !== 'tools/call')
            return route.continue();
        // The service receives the action, but OR3 never sees the response.
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        await response.dispose();
        await route.abort('failed');
    });
    evidence.replies.push(request('lost-response'), completion('Check what happened before requesting another search.'));
    await send(page, 'Search when the service can receive the request but loses its reply.');
    await finished(page, 'Check what happened before requesting another search.');
    await expect(unknown).toHaveCount(3);
    await page.reload();
    await expect(unknown).toHaveCount(3);
    expect((await evidence.counts('after an unconfirmed action and reload', 'unlabelled')).call).toBe(before + 6);
    evidence.verify();
});

// A service's own usage guidance must not stop its actions from being offered right after connecting.
test('A · a connector with server guidance is offered under its own name without a reload', async ({ page, evidence }) => {
    const guided = 'Guided Notes';
    await evidence.launch();
    await openDashboard(page);
    await addConnector(page, guided, 'instructions');
    await closeDashboard(page);
    await enable(page, guided);
    evidence.replies.push(async (route, body) => {
        const offered = body.tools?.filter(tool => tool.function?.name.startsWith('or3_connector_')) ?? [];
        expect(offered.length).toBeGreaterThan(0);
        for (const tool of offered) {
            expect(tool.function?.description).toMatch(/^Guided Notes connector: /);
            expect(tool.function?.description).toContain('Use project names when looking up decisions.');
        }
        await completion('Guided Notes was offered.')(route, body);
    });
    await send(page, 'Look up the launch decision in Guided Notes.');
    await finished(page, 'Guided Notes was offered.');
    evidence.verify();
});

test('A · per-chat opt-in, one saved source, and execution denial', async ({ page, evidence }, info) => {
    const { requests, replies } = evidence;
    await evidence.launch();
    replies.push(completion('Existing chat saved.'));
    await send(page, 'A chat created before adding Team Notes');
    await finished(page, 'Existing chat saved.');
    const existing = await currentThread(page);
    const existingTab = page.getByRole('tab', { name: /^A chat created before adding Team/ });

    // The fixture's counts are shared by every test in the run, so compare with this test's start.
    const start = await evidence.counts('before dashboard Test');
    await openDashboard(page);
    await addConnector(page, team, 'open');
    const checked = await evidence.counts('after dashboard Test');
    expect(checked.initialize).toBeGreaterThan(start.initialize);
    expect(checked.list).toBeGreaterThan(start.list);
    expect(checked.call).toBe(start.call);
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
    await expect(grant(page, team)).toBeChecked();
    await grant(page, team).click();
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
    // The row reads like other tool calls; the source title is inside.
    await source.locator('summary').filter({ hasText: 'Searched Team Notes' }).click();
    await expect(source.getByText('Friday launch decision', { exact: true })).toBeVisible();
    await expect(excerpt).toBeVisible();
    await expect(open).toHaveAttribute('href', sourceUrl);
    expect((await evidence.counts('after answer and expansion')).call).toBe(start.call + 1);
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
    expect((await evidence.counts('after saved chat reload')).call).toBe(start.call + 1);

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
    expect((await evidence.counts('after ungranted model call')).call).toBe(start.call + 1);
    await expect(cards).toHaveCount(0);
    await openDashboard(page);
    await button(page, `Configure ${team}`).click();
    const readPermission = row(page, team).getByRole('combobox', { name: 'Search notes', exact: true });
    await choosePermission(readPermission, 'off');
    await closeDashboard(page);
    await picker(page);
    await expect(grant(page, team)).toBeDisabled();
    await button(page, 'Close chat settings').click();
    await page.getByRole('tab', { name: 'Check this new chat', exact: true }).click();
    await expect(page).toHaveURL(answerUrl);
    await expect(replyText(page, decision)).toBeVisible();
    replies.push(completion('The read stays off in the original chat.'));
    await send(page, 'Check the old chat after withdrawing its read permission');
    await finished(page, 'The read stays off in the original chat.');
    expect(connectorNames(requests.at(-1)!)).toEqual([]);
    evidence.receipt.notes = { sourceUrl, sourcesBeforeAndAfterReload: 1, rejectedCallResult: rejection?.content };
    evidence.verify();
});

test('B · setup, last used, reconnect, incompatible and temporary states', async ({ page, evidence }) => {
    await evidence.launch();
    await openDashboard(page);
    const before = await evidence.counts('before setup');
    await addConnector(page, team, 'open');
    const teamRow = row(page, team);
    await testFromList(page, team);
    await expect.poll(async () => (await evidence.counts('after setup and retest')).list).toBe(before.list + 2);
    await expect(teamRow.getByText(`Checking ${team}`)).toHaveCount(0);
    await expect(teamRow.getByText('Ready', { exact: true })).toBeVisible();
    await expect(teamRow.getByText('Not used yet', { exact: true })).toBeVisible();
    const retested = await evidence.counts('after setup and retest');
    expect(retested.list - before.list).toBe(2);
    expect(retested.call).toBe(before.call);
    await button(page, `Configure ${team}`).click();
    await button(page, `Disconnect ${team}`).click();
    await expect(teamRow.getByText('Disconnected', { exact: true })).toBeVisible();
    await button(page, `Reconnect ${team}`).click();
    await expect(teamRow.getByText('Ready', { exact: true })).toBeVisible();
    await expect(teamRow.getByText('Not used yet', { exact: true })).toBeVisible();
    const reconnected = await evidence.counts('after reconnect');
    expect(reconnected.list - retested.list).toBe(1);
    expect(reconnected.call).toBe(before.call);

    await button(page, 'Back to Connectors').click();
    await addConnector(page, 'Incompatible Notes', 'incompatible');
    await addConnector(page, 'Outage Notes', 'outage');
    await evidence.counts('after incompatible Test', 'incompatible');
    await evidence.counts('after outage Test', 'outage');
    await closeDashboard(page);
    await picker(page);
    await expect(grant(page, team)).toBeEnabled();
    await expect(grant(page, 'Incompatible Notes')).toHaveCount(0);
    // A connector that needs attention opens its own page with the fix and its switch.
    await expect(grant(page, 'Outage Notes')).toHaveCount(0);
    await page.getByRole('button', { name: /^Outage Notes/ }).click();
    await expect(page.getByRole('heading', { name: 'Outage Notes', exact: true })).toBeVisible();
    await expect(grant(page, 'Outage Notes')).toBeVisible();
    await expect(button(page, 'Try Outage Notes again')).toBeVisible();
    evidence.receipt.notes = { testLastUse: 'Not used yet', reconnect: 'Disconnected → Ready',
        incompatibleInPicker: false, outageInPicker: true };
    evidence.verify();
});

test('Editing keeps a chat opt-in after renaming and revokes it after an address change', async ({ page, evidence }) => {
    await evidence.launch();
    await openDashboard(page);
    await connectDraft(page, team, fixtures.keyed, key);
    await expect(row(page, team).getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
    await closeDashboard(page);
    await enable(page, team);
    evidence.replies.push(completion('The original chat is saved.'));
    await send(page, 'Keep this chat for the connector edit');
    await finished(page, 'The original chat is saved.');
    expect(connectorNames(evidence.requests.at(-1)!)).toHaveLength(1);

    const renamed = 'Renamed Notes';
    const panel = dashboard(page);
    await openDashboard(page);
    await button(page, `Configure ${team}`).click();
    await button(page, 'Edit details').click();
    await panel.getByLabel('Name', { exact: true }).fill(renamed);
    await button(page, 'Save changes').click();
    await expect(row(page, renamed)).toBeVisible();
    await closeDashboard(page);
    await picker(page);
    await expect(grant(page, renamed)).toBeChecked();
    await button(page, 'Close chat settings').click();

    await openDashboard(page);
    await button(page, `Configure ${renamed}`).click();
    await button(page, 'Edit details').click();
    await panel.getByLabel('Web address', { exact: true }).fill(fixtures['calendar-recovery']);
    await button(page, 'Save changes').click();
    await expect(panel.getByLabel('Web address', { exact: true })).toBeHidden();
    await button(page, `Test ${renamed}`).click();
    await row(page, renamed).getByLabel(`Key for ${renamed}`, { exact: true }).fill(key);
    await button(page, `Connect ${renamed}`).click();
    await expect(row(page, renamed).getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
    await button(page, 'Replace key').click();
    await row(page, renamed).getByLabel(`Key for ${renamed}`, { exact: true }).fill(key + '-alternate');
    await button(page, 'Save new key').click();
    await expect(button(page, 'Replace key')).toBeVisible();
    await closeDashboard(page);
    await picker(page);
    await expect(grant(page, renamed)).toBeEnabled();
    await expect(grant(page, renamed)).not.toBeChecked();
    await button(page, 'Close chat settings').click();
    evidence.replies.push(completion('The new address stays off in this chat.'));
    await send(page, 'Check that the replacement needs a new opt-in');
    await finished(page, 'The new address stays off in this chat.');
    expect(connectorNames(evidence.requests.at(-1)!)).toEqual([]);
    evidence.receipt.notes = { renameKeptOptIn: true, addressChangeRevokedOptIn: true, addressChangeClearedKey: true, replacedKey: true };
    evidence.verify();
});

test('A connector selected by default can lose its key without blocking ordinary chat', async ({ page, evidence }) => {
    await evidence.launch(undefined, true);
    await openDashboard(page);
    await addConnector(page, locked, 'keyed', key);
    await closeDashboard(page);
    evidence.replies.push(async (route, body) => {
        expect(connectorNames(body)).toHaveLength(1);
        return completion('The optional connector is ready.')(route, body);
    });
    await send(page, 'Start a chat with the ready connector available.');
    await finished(page, 'The optional connector is ready.');
    await page.reload();
    await expect(input(page)).toBeEditable();
    evidence.replies.push(async (route, body) => {
        expect(connectorNames(body)).toEqual([]);
        return completion('Your chat could still send.')(route, body);
    });
    await send(page, 'Say hello.');
    await finished(page, 'Your chat could still send.');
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
    await openComposerWarnings(page);
    await expect(notice).toBeVisible();
    const beforeBlocked = requests.length;
    const requestsWhileBlocked: string[] = [];
    const recordBlocked = (request: Request) => {
        if (new URL(request.url()).origin === 'https://openrouter.ai') requestsWhileBlocked.push(request.url());
    };
    page.on('request', recordBlocked);
    await send(page, question);
    await expect(input(page)).toHaveText(question);
    await openComposerWarnings(page);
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
    await openComposerWarnings(page);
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
    await testFromList(page, team);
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
    await testFromList(page, team);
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
        await button(page, `Configure ${team}`).click();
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

const people = { organizer: 'Mira Chen', guest: 'Sam Rivera' };
const calendarName = 'Office Calendar';
const morning = /Pick .*10:00 AM/;
const afternoon = /Pick .*1:00 PM/;
const slotCard = (page: Page) => page.getByRole('group', { name: 'Available times', exact: true });
const review = (page: Page) => page.getByRole('group', { name: /^(Review invitation|Invitation details)$/ });
const approve = (page: Page) => review(page).getByRole('button', { name: 'Send invitation', exact: true });
const calendarCall = (description: RegExp, id: string, args: object): Reply => (route, body) => {
    const action = body.tools?.find(tool => description.test(tool.function?.description ?? ''))?.function;
    expect(action).toBeTruthy();
    return route.fulfill({ contentType: 'text/event-stream',
        body: toolResponse([{ name: action!.name, id, args: JSON.stringify(args) }]) });
};

async function addCalendar(page: Page, fixture: CalendarFixture, options: {
    sessionKey?: string; writeOnly?: boolean; askForTimes?: boolean;
} = {}) {
    await openDashboard(page);
    await connectDraft(page, calendarName, fixtures[fixture], options.sessionKey);
    const card = row(page, calendarName);
    await expect(card.getByRole('status').getByText('Ready', { exact: true })).toBeVisible();
    // Reads start on and invitations always require review.
    const findTimes = card.getByRole('combobox', { name: 'Find times', exact: true });
    const send = card.getByRole('combobox', { name: 'Send invitations — asks you first', exact: true });
    await expect(findTimes).toHaveText('Runs automatically');
    await expect(send).toHaveText('Ask first');
    await expectAutomaticChoice(send, false);
    if (options.writeOnly || options.askForTimes) {
        const mode = options.writeOnly ? 'off' : 'ask';
        await choosePermission(findTimes, mode);
    }
    await closeDashboard(page);
    await enable(page, calendarName);
}

function calendarLastUse(page: Page, fixture: CalendarFixture) {
    return page.evaluate(url => {
        const entry = Object.keys(localStorage).filter(key => key.startsWith('or3.connectors.'))
            .map(key => JSON.parse(localStorage.getItem(key)!)).find(connector => connector.url === url);
        return entry.lastUsedAt as number | null;
    }, fixtures[fixture]);
}

async function restoreCalendarKey(page: Page, sessionKey: string) {
    await openComposerWarnings(page);
    await button(page, `Enter key for ${calendarName}`).click();
    await page.getByLabel(`Key for ${calendarName}`, { exact: true }).fill(sessionKey);
    await button(page, `Connect ${calendarName}`).click();
    await expect(page.getByLabel(`Key for ${calendarName}`, { exact: true })).toHaveCount(0);
    await button(page, 'Close chat settings').click();
}

async function changeCalendar(page: Page, fixture: CalendarFixture, data: object) {
    const response = await page.request.post(new URL('/control', fixtures[fixture]).href, { data });
    expect(response.status()).toBe(204);
}

async function calendarCredentialStorage(page: Page, fixture: CalendarFixture) {
    return page.evaluate(async ({ address, key }) => {
        const values = Object.values(localStorage);
        const connector = Object.keys(localStorage).filter(name => name.startsWith('or3.connectors.'))
            .map(name => JSON.parse(localStorage.getItem(name)!))
            .find(entry => entry.url === address);
        if (!connector) throw new Error('Calendar connection settings were not saved.');
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(connector.grant + ':' + key));
        const plainHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
        return { storesKey: values.some(value => value.includes(key)), storesPlainHash: values.some(value => value.includes(plainHash)) };
    }, { address: fixtures[fixture], key });
}

async function calendarScreenshot(page: Page, info: TestInfo, name: string) {
    const output = process.env.CONNECTORS_CALENDAR_OUTPUT;
    const path = output ? resolve(output, name + '.png') : info.outputPath(name + '.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach(name, { path, contentType: 'image/png' });
}

test('Calendar · select, reload, edit, cancel, recheck and send once', async ({ page, evidence }, info) => {
    await evidence.launch();
    await openDashboard(page);
    await addConnector(page, team, 'open');
    await closeDashboard(page);
    await addCalendar(page, 'calendar', { askForTimes: true });
    expect(await calendarLastUse(page, 'calendar')).toBeNull();
    evidence.replies.push(calendarCall(/Find times/, 'find-times-for-mira', people), completion('Here are the available times.'));
    await send(page, 'Find half an hour for Mira and Sam.');
    await expect(button(page, 'Always allow')).toBeEnabled();
    await button(page, 'Always allow').click();
    await finished(page, 'Here are the available times.');
    const chat = await currentThread(page);
    await expect(slotCard(page).getByRole('button', { name: /^Pick / })).toHaveCount(2);
    await button(page, morning).click();
    const invitation = review(page);
    await expect(invitation).toContainText('Mira Chen');
    await expect(invitation).toContainText('Sam Rivera');
    await expect(invitation).toContainText('Team Calendar');
    await expect(invitation).toContainText('Dec 4, 2026');
    await expect(invitation).toContainText('America/Phoenix');
    await expect(invitation).toContainText('10:00 AM');
    const previewUse = await calendarLastUse(page, 'calendar');
    expect(previewUse).toBeGreaterThan(0);
    const initial = await evidence.counts('slot selected', 'calendar');
    expect(initial.calendar).toEqual({ find_times: 1, check_time: 0, send_invitation: 0, find_invitation: 0 });
    await page.reload();
    await expect(page).toHaveURL(chat);
    await expect(button(page, morning)).toHaveAttribute('aria-pressed', 'true');
    await expect(invitation).toBeVisible();
    expect(await evidence.counts('selection restored', 'calendar')).toEqual(initial);

    await approve(page).scrollIntoViewIfNeeded();
    await calendarScreenshot(page, info, 'review-desktop');
    await page.setViewportSize({ width: 320, height: 850 });
    await approve(page).scrollIntoViewIfNeeded();
    await expect(approve(page)).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await calendarScreenshot(page, info, 'review-320px');
    await page.setViewportSize({ width: 1440, height: 960 });

    const edit = button(page, 'Edit invitation');
    const slotButton = button(page, morning);
    await expect.soft(slotButton).toHaveAccessibleName(new RegExp((await slotButton.innerText()).trim()));
    const invitationText = page.getByRole('textbox', { name: 'Invitation text', exact: true });
    await edit.press('Enter');
    await expect(invitationText).toBeFocused();
    await button(page, 'Discard edits').press('Enter');
    await expect(edit).toBeFocused();
    await edit.press('Enter');
    await invitationText.fill('Could we discuss Friday’s launch?');
    await button(page, 'Review changes').press('Enter');
    await expect(edit).toBeFocused();
    await expect(invitation).toContainText('Could we discuss Friday’s launch?');
    await button(page, 'Cancel invitation').click();
    await expect(invitation.getByRole('status')).toHaveText('Invitation canceled.');
    expect(await evidence.counts('after cancel', 'calendar')).toEqual(initial);

    await button(page, morning).click();
    await expect(invitation).not.toContainText('Could we discuss Friday’s launch?');
    await picker(page);
    await grant(page, calendarName).click();
    await expect(grant(page, calendarName)).not.toBeChecked();
    await button(page, 'Close chat settings').click();
    await approve(page).click();
    await expect(invitation.getByRole('status')).toHaveText('Invitation wasn’t sent.');
    expect(await evidence.counts('after chat grant revoked', 'calendar')).toEqual(initial);
    await enable(page, calendarName);

    expect(await calendarLastUse(page, 'calendar')).toBe(previewUse);
    await changeCalendar(page, 'calendar', { take: 'morning' });
    await approve(page).click();
    await expect(slotCard(page)).toContainText('That time was taken. Choose another time.');
    await expect(button(page, morning)).toHaveCount(0);
    const rechecked = await calendarLastUse(page, 'calendar');
    expect(rechecked).toBeGreaterThan(previewUse!);
    const taken = await evidence.counts('after taken time', 'calendar');
    expect(taken.calendar).toEqual({ ...initial.calendar, check_time: 1 });
    await button(page, afternoon).click();
    await expect(invitation).toContainText('1:00 PM');
    await edit.click();
    await page.getByRole('textbox', { name: 'Invitation text', exact: true }).fill('Bring the rollout checklist.');
    await button(page, 'Review changes').click();
    await approve(page).click();
    await expect(invitation.getByRole('status')).toHaveText('Invitation sent.');
    const sent = await calendarLastUse(page, 'calendar');
    expect(sent).toBeGreaterThan(rechecked!);
    const booked = await evidence.counts('after approved booking', 'calendar');
    expect(booked.calendar).toEqual({ ...initial.calendar, check_time: 2, send_invitation: 1 });
    expect(booked.bookings).toMatchObject([{ ...people, slot: { id: 'afternoon' }, text: 'Bring the rollout checklist.' }]);
    await page.reload();
    await expect(invitation.getByRole('status')).toHaveText('Invitation sent.');
    expect(await calendarLastUse(page, 'calendar')).toBe(sent);
    await openDashboard(page);
    await expect(row(page, calendarName).locator('time')).toHaveAttribute('datetime', new Date(sent!).toISOString());
    await expect(row(page, team).getByText('Not used yet')).toBeVisible();
    await button(page, `Configure ${calendarName}`).click();
    await expect(row(page, calendarName).getByRole('combobox', { name: 'Find times', exact: true })).toHaveText('Runs automatically');
    evidence.receipt.notes.lastUse = { previewUse, rechecked, sent, reopened: sent, otherConnection: null };
    expect(await evidence.counts('after reopening sent invitation', 'calendar')).toEqual(booked);
    evidence.verify();
});

test('Calendar · model proposal and lost reply recover without resending', async ({ page, evidence }, info) => {
    const fixture = 'calendar-recovery';
    await evidence.launch();
    await addCalendar(page, fixture, { sessionKey: key });
    const afterTest = await calendarCredentialStorage(page, fixture);
    evidence.receipt.notes.credentialStorageAfterTest = afterTest;
    expect.soft(afterTest).toEqual({ storesKey: false, storesPlainHash: false });
    evidence.replies.push(calendarCall(/Find times/, 'read-calendar', people),
        calendarCall(/Propose an invitation/, 'propose-calendar', { ...people, slotId: 'morning' }),
        completion('Your invitation is ready to review.'));
    await send(page, 'Find a time and prepare an invitation for Mira and Sam.');
    await finished(page, 'Your invitation is ready to review.');
    const invitation = review(page);
    await expect(invitation).toContainText('Sam Rivera');
    const proposedAt = await calendarLastUse(page, fixture);
    const proposed = await evidence.counts('after model proposal', fixture);
    expect(proposed.calendar).toMatchObject({ send_invitation: 0, find_invitation: 0 });
    await changeCalendar(page, fixture, { wrongWriteHint: true });
    await approve(page).click();
    await expect(invitation.getByRole('status')).toHaveText('Invitation wasn’t sent.');
    expect((await evidence.counts('after the send definition changed', fixture)).calendar).toEqual(proposed.calendar);

    expect(await calendarLastUse(page, fixture)).toBe(proposedAt);
    await changeCalendar(page, fixture, { wrongWriteHint: false, loseResponse: true, hideOutcome: true });
    await approve(page).click();
    await expect(invitation.getByRole('status')).toHaveText('We couldn’t confirm whether the invitation was sent.');
    const unknown = await evidence.counts('after automatic outcome check', fixture);
    await expect(invitation.getByText('Selected time', { exact: true })).toBeVisible();
    await calendarScreenshot(page, info, 'proposal-selected-time');
    expect(unknown.calendar).toMatchObject({ check_time: 1, send_invitation: 1, find_invitation: 1 });
    expect(unknown.bookings).toHaveLength(1);
    const unknownAt = await calendarLastUse(page, fixture);
    expect(unknownAt).toBeGreaterThan(proposedAt!);
    const afterApproval = await calendarCredentialStorage(page, fixture);
    evidence.receipt.notes.credentialStorageAfterApproval = afterApproval;
    expect.soft(afterApproval).toEqual({ storesKey: false, storesPlainHash: false });
    await expect(approve(page)).toHaveCount(0);

    // Another tab can reconnect using a different account with the same display name.
    const other = await page.context().newPage();
    try {
        await other.route('https://openrouter.ai/**', route => route.abort());
        await other.goto(await currentThread(page));
        await restoreCalendarKey(other, key + '-alternate');
        await changeCalendar(page, fixture, { hideOutcome: false });
        for (const tab of [other, page]) {
            await button(tab, 'Check invitation status').click();
            await expect(button(tab, 'Check invitation status')).toBeEnabled();
            await expect(review(tab).getByRole('status')).toHaveText('We couldn’t confirm whether the invitation was sent.');
            await expect(approve(tab)).toHaveCount(0);
        }
        const changed = await evidence.counts('after checking from both tabs after account replacement', fixture);
        expect(changed.calendar).toEqual(unknown.calendar);
        expect(changed.bookings).toEqual(unknown.bookings);

        await other.addInitScript(() => {
            const sign = SubtleCrypto.prototype.sign;
            SubtleCrypto.prototype.sign = function (algorithm, ...args) {
                if (algorithm === 'HMAC' || (typeof algorithm === 'object' && algorithm.name === 'HMAC'))
                    return Promise.reject(new DOMException('HMAC unavailable', 'NotSupportedError'));
                return sign.call(this, algorithm, ...args);
            };
        });
        await other.reload();
        await restoreCalendarKey(other, key);
        const unbound = await evidence.counts('after restoring the original key without credential binding', fixture);
        expect(unbound.calendar).toEqual(unknown.calendar);
        expect(unbound.bookings).toEqual(unknown.bookings);
        await button(other, 'Check invitation status').click();
        await expect(button(other, 'Check invitation status')).toBeEnabled();
        await expect(review(other).getByRole('status')).toHaveText('We couldn’t confirm whether the invitation was sent.');
        await expect(approve(other)).toHaveCount(0);
        expect(await evidence.counts('after checking without credential binding', fixture)).toEqual(unbound);
    } finally {
        await other.close();
    }

    await page.reload();
    await expect(invitation.getByRole('status')).toHaveText('We couldn’t confirm whether the invitation was sent.');
    await expect(approve(page)).toHaveCount(0);
    expect((await evidence.counts('after reload with an unknown outcome', fixture)).calendar).toEqual(unknown.calendar);
    await restoreCalendarKey(page, key);
    // A readable reply for a different invitation is not a successful lookup for this card.
    let mismatchedReplies = 0;
    const wrongRequest = async (route: Route) => {
        const rpc = route.request().postDataJSON();
        if (rpc?.method !== 'tools/call' || rpc.params?.name !== 'find_invitation') return route.continue();
        mismatchedReplies++;
        await route.fulfill({ headers: { 'access-control-allow-origin': new URL(page.url()).origin },
            json: { jsonrpc: '2.0', id: rpc.id, result: {
                content: [], structuredContent: { requestId: 'different-invitation', status: 'sent' },
            } } });
    };
    await page.route(fixtures[fixture], wrongRequest);
    await button(page, 'Check invitation status').click();
    await expect.poll(() => mismatchedReplies).toBe(1);
    await expect(button(page, 'Check invitation status')).toBeEnabled();
    await expect(invitation.getByRole('status')).toHaveText('We couldn’t confirm whether the invitation was sent.');
    expect(await calendarLastUse(page, fixture)).toBe(unknownAt);
    await page.unroute(fixtures[fixture], wrongRequest);
    await button(page, 'Check invitation status').click();
    await expect(invitation.getByRole('status')).toHaveText('Invitation sent.');
    const foundAt = await calendarLastUse(page, fixture);
    await expect(invitation).toHaveAccessibleName('Invitation details');
    await calendarScreenshot(page, info, 'proposal-confirmed');
    expect(foundAt).toBeGreaterThan(unknownAt!);
    evidence.receipt.notes.lastUse = { proposedAt, unknownAt, foundAt };
    const recovered = await evidence.counts('after recovery', fixture);
    expect(recovered.calendar).toEqual({ ...unknown.calendar, find_invitation: 2 });
    expect(recovered.bookings).toEqual(unknown.bookings);

    await changeCalendar(page, fixture, { wrongWriteHint: true });
    await openDashboard(page);
    await testFromList(page, calendarName);
    await button(page, `Configure ${calendarName}`).click();
    await expect(row(page, calendarName).getByRole('combobox', { name: 'Find times', exact: true })).toHaveText('Runs automatically');
    await expect(row(page, calendarName).getByRole('combobox', { name: /^Send invitations/ })).toHaveCount(0);
    expect((await evidence.counts('after testing the changed calendar again', fixture)).calendar).toEqual(recovered.calendar);
    expect(await calendarLastUse(page, fixture)).toBe(foundAt);
    evidence.verify();
});

test('Calendar · two queued approvals require a fresh click after a lost reply', async ({ page, evidence }) => {
    const fixture = 'calendar-race';
    const callId = 'race-invitation';
    await evidence.launch();
    await addCalendar(page, fixture);
    evidence.replies.push(calendarCall(/Propose an invitation/, callId, { ...people, slotId: 'morning' }),
        completion('Your invitation is ready to review.'));
    await send(page, 'Prepare an invitation for Mira and Sam.');
    await finished(page, 'Your invitation is ready to review.');
    await changeCalendar(page, fixture, { dropNextSend: true });

    const other = await page.context().newPage();
    try {
        await other.route('https://openrouter.ai/**', route => route.abort());
        await other.goto(await currentThread(page));
        for (const tab of [page, other]) await expect(approve(tab)).toBeEnabled();
        const lock = await review(page).evaluate((node, callId) =>
            'or3.connector-writes.' + JSON.stringify([node.closest('[data-msg-id]')!.getAttribute('data-msg-id'), callId]), callId);
        const held = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        await page.exposeFunction('holdCalendarApproval', () => {
            held.resolve();
            return release.promise;
        });
        await page.evaluate(lock => {
            const hold = (window as Window & { holdCalendarApproval?: () => Promise<void> }).holdCalendarApproval!;
            void navigator.locks.request(lock, () => hold());
        }, lock);
        try {
            await held.promise;
            await approve(page).click();
            await approve(other).click();
            await expect.poll(() => page.evaluate(async lock =>
                (await navigator.locks.query()).pending?.filter(request => request.name === lock).length, lock)).toBe(2);
        } finally {
            release.resolve();
        }

        await expect.poll(() => page.evaluate(async lock => {
            const { held, pending } = await navigator.locks.query();
            return [...held ?? [], ...pending ?? []].some(request => request.name === lock);
        }, lock)).toBe(false);
        const afterQueued = await evidence.counts('after both approvals completed', fixture);
        expect(afterQueued.calendar).toEqual({ find_times: 1, check_time: 1, send_invitation: 1, find_invitation: 1 });
        expect(afterQueued.bookings).toEqual([]);
        for (const tab of [page, other]) await expect(approve(tab)).toBeEnabled();
        await expect(review(other).getByRole('status')).toHaveText('Invitation wasn’t sent.');
        await approve(other).click();
        await expect(review(page).getByRole('status')).toHaveText('Invitation sent.');
        const afterFresh = await evidence.counts('after a fresh approval', fixture);
        expect(afterFresh.calendar?.send_invitation).toBe(2);
        expect(afterFresh.bookings).toHaveLength(1);
    } finally {
        await other.close();
    }
    evidence.verify();
});

test('Calendar · project policy can deny the read used by an invitation proposal', async ({ page, evidence }) => {
    const fixture = 'calendar-privacy';
    await evidence.launch();
    await addCalendar(page, fixture, { sessionKey: key });
    evidence.replies.push(completion('This chat will test calendar policy.'));
    await send(page, 'Start a chat for calendar policy.');
    await finished(page, 'This chat will test calendar policy.');
    const threadId = new URL(await currentThread(page)).pathname.split('/').at(-1)!;
    // The project settings UI currently lists connector tools as unavailable.
    // Seed the same persisted policy a project can receive from another client.
    const readTool = await page.evaluate(async ({ address, threadId }) => {
        const connector = Object.keys(localStorage).filter(name => name.startsWith('or3.connectors.'))
            .map(name => JSON.parse(localStorage.getItem(name)!)).find(entry => entry.url === address);
        const readTool: string = connector.actions.find((action: { name: string }) => action.name === 'find_times').toolName;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const open = indexedDB.open('or3-db');
            open.onsuccess = () => resolve(open.result);
            open.onerror = () => reject(open.error);
        });
        try {
            await new Promise<void>((resolve, reject) => {
                const projectId = 'calendar-policy-project';
                const tx = db.transaction(['current_threads', 'current_projects', 'current_posts'], 'readwrite');
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error);
                const threads = tx.objectStore('current_threads');
                const thread = threads.get(threadId);
                thread.onsuccess = () => { threads.put({ ...thread.result, project_id: projectId }); };
                const timestamps = { created_at: 1, updated_at: 1, clock: 1, deleted: false };
                tx.objectStore('current_projects').put({ id: projectId, name: 'Calendar policy', data: [], ...timestamps });
                tx.objectStore('current_posts').put({
                    id: 'project-settings-' + projectId, title: projectId, postType: 'or3:project-settings',
                    content: JSON.stringify({ version: 1, instructions: '', brief: '', default_model: null,
                        tools: { [readTool]: { mode: 'disabled', resources: [] } }, excluded_chat_ids: [] }),
                    ...timestamps,
                });
            });
        } finally { db.close(); }
        return readTool;
    }, { address: fixtures[fixture], threadId });
    await page.reload();
    await restoreCalendarKey(page, key);
    const before = await evidence.counts('before a project proposal with Find times disabled', fixture);
    evidence.replies.push(async (route, body) => {
        expect(toolNames(body)).not.toContain(readTool);
        await calendarCall(/Propose an invitation/, 'project-proposal', { ...people, slotId: 'morning' })(route, body);
    }, completion('The project proposal is unavailable.'));
    await send(page, 'Prepare an invitation in this project.');
    await finished(page, 'The project proposal is unavailable.');
    expect.soft(await evidence.counts('after the denied project proposal', fixture)).toEqual(before);
    expect.soft(JSON.stringify(evidence.requests.at(-1)?.messages.at(-1)?.content)).toContain('disabled for this project');
    await expect(review(page)).toHaveCount(0);
    evidence.verify();
});

test('Calendar · proposals honor read grants and private drafts require a connected key', async ({ page, evidence }) => {
    const fixture = 'calendar-privacy';
    await evidence.launch();
    await addCalendar(page, fixture, { sessionKey: key, writeOnly: true });
    const before = await evidence.counts('write-only calendar', fixture);
    evidence.replies.push(calendarCall(/Propose an invitation/, 'no-read-grant', { ...people, slotId: 'morning' }),
        completion('The proposal is unavailable.'));
    await send(page, 'Prepare an invitation for Mira and Sam.');
    await finished(page, 'The proposal is unavailable.');
    expect.soft(await evidence.counts('after proposing without Find times', fixture)).toEqual(before);
    expect.soft(JSON.stringify(evidence.requests.at(-1)?.messages.at(-1)?.content)).toContain('Enable Find times');
    await expect.soft(review(page)).toHaveCount(0);

    await openDashboard(page);
    await button(page, `Configure ${calendarName}`).click();
    const findTimes = row(page, calendarName).getByRole('combobox', { name: 'Find times', exact: true });
    await choosePermission(findTimes, 'auto');
    await closeDashboard(page);
    const granted = await evidence.counts('with Find times enabled', fixture);
    evidence.replies.push(calendarCall(/Propose an invitation/, 'malformed-slot', { ...people, slotId: 'bad slot!' }),
        completion('The slot is invalid.'));
    await send(page, 'Prepare an invitation for the malformed slot.');
    await finished(page, 'The slot is invalid.');
    expect.soft(await evidence.counts('after proposing a malformed slot ID', fixture)).toEqual(granted);

    evidence.replies.push(calendarCall(/Propose an invitation/, 'private-draft', { ...people, slotId: 'morning' }),
        completion('Review the calendar invitation.'));
    await send(page, 'Prepare a valid invitation for Mira and Sam.');
    await finished(page, 'Review the calendar invitation.');
    await expect(review(page).last()).toBeVisible();
    await page.reload();
    await review(page).last().getByRole('button', { name: 'Edit invitation', exact: true }).click();
    await page.getByRole('textbox', { name: 'Invitation text', exact: true }).fill(`Test draft ${key}`);
    await button(page, 'Review changes').click();
    await expect.soft(page.getByText('Reconnect the calendar before saving invitation changes.', { exact: true })).toBeVisible();
    await page.reload();
    await expect(review(page).last()).toContainText('Could we meet at this time?');
    await expect(review(page).last()).not.toContainText(key);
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
const quillFavorite = { ...quillMini, canonical_slug: 'acme/quill-mini-stable' };
const quillPro = catalogModel('acme/quill-pro', 'Quill Pro', true, '0.000003', '0.000015');
// Closer in price than Quill Pro, but from another maker.
const wrenLite = catalogModel('wren/wren-lite', 'Wren Lite', true, '0.00000025', '0.0000007');
const offerNotice = (page: Page) => page.getByRole('dialog').getByRole('status').filter({ hasText: 'can’t use' });

/** Picks a model the way a person does: the in-panel picker on narrow composers, the full catalog on wide ones. */
async function pickCatalogModel(page: Page, entry: { id: string; name: string }, favorite = false) {
    await page.getByRole('tabpanel').getByRole('button', { name: 'Settings', exact: true }).click();
    const currentModel = button(page, 'Current model');
    if (await currentModel.isVisible()) {
        await currentModel.click();
        await page.locator(`[data-model-id="${entry.id}"]`).getByRole('button', { name: new RegExp(`^${entry.name}`) }).click();
        if (favorite) {
            await button(page, 'Add to favorites').click();
            await expect(button(page, 'Remove from favorites')).toHaveAttribute('aria-pressed', 'true');
        }
        await button(page, `Switch to ${entry.name}`).click();
        await button(page, 'Close chat settings').click();
        return;
    }
    await button(page, /^Model catalog/).click();
    const card = page.locator(`[data-model-id="${entry.id}"]`).first();
    if (favorite) {
        await card.getByRole('button', { name: 'Add to favorites', exact: true }).click();
        await expect(card.getByRole('button', { name: 'Remove from favorites', exact: true })).toBeVisible();
    }
    await card.getByRole('button', { name: 'Use model', exact: true }).click();
    await expect(card).toBeHidden();
}

/** Desktop and 320px, light and dark, under test-results/connectors-model-offer-2. */
async function offerScreenshots(page: Page, info: TestInfo, name: string) {
    for (const [width, height, scheme] of [[1440, 960, 'light'], [1440, 960, 'dark'], [320, 850, 'light'], [320, 850, 'dark']] as const) {
        await page.setViewportSize({ width, height });
        await page.emulateMedia({ colorScheme: scheme });
        await expect(offerNotice(page)).toBeInViewport();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        const path = resolve('test-results/connectors-model-offer-2', `${name}-${width === 320 ? '320px' : 'desktop'}-${scheme}.png`);
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach(`${name}-${width}-${scheme}`, { path, contentType: 'image/png' });
    }
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.emulateMedia({ colorScheme: 'light' });
}

test('Model offer · switch only this chat, disclose the price, keep the draft', async ({ page, evidence }, info) => {
    const { requests, replies } = evidence;
    await page.setViewportSize({ width: 1440, height: 960 });
    // The Retro desktop composer exposes the favorites picker.
    await page.context().addCookies([{ name: 'or3_active_theme', value: 'retro', domain: '127.0.0.1', path: '/' }]);
    await page.addInitScript(() => localStorage.setItem('activeTheme', 'retro'));
    await evidence.launch([fixtureModel, quillFavorite, wrenLite, quillPro]);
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
    await pickCatalogModel(page, quillFavorite, true);
    const favorites = page.locator('[id^="model-select-menu-"]');
    await favorites.click();
    await page.getByRole('option', { name: /^Quill Mini/ }).click();
    await expect(favorites).toHaveAccessibleName(`Current model: ${quillFavorite.canonical_slug}`);
    await enable(page, team);

    const before = requests.length;
    const calls = (await evidence.counts('before model offer')).call;
    await input(page).fill(question);
    await openComposerWarnings(page);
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
    await picker(page);
    const connectors = page.getByRole('switch', { name: 'Use connectors in this chat' });
    await connectors.click();
    await expect(connectors).not.toBeChecked();
    await button(page, 'Close chat settings').click();
    replies.push(completion('New chat started from Quill Mini.'));
    await send(page, 'Which model starts a new chat?');
    await finished(page, 'New chat started from Quill Mini.');
    expect(requests.at(-1)!.model).toBe(quillFavorite.canonical_slug);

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
    // Cached catalog rows can outlive the credentials and metadata that make them usable.
    const disconnected = catalogModel('@openai/gpt-4o-mini', 'OpenAI fixture', true, '0.0000002', '0.0000006');
    const missingContext = { ...quillPro, context_length: 0, top_provider: { ...quillPro.top_provider, context_length: 0 } };
    await evidence.launch([quillMini, disconnected, missingContext]);
    await openDashboard(page);
    await addConnector(page, team, 'open');
    await closeDashboard(page);
    await pickCatalogModel(page, quillMini);
    await enable(page, team);

    const calls = (await evidence.counts('before no-offer send')).call;
    await input(page).fill(question);
    await openComposerWarnings(page);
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

test('Model offer · keep the image and the connector on the same turn', async ({ page, evidence }) => {
    const unknownVision = { ...quillPro, architecture: { ...quillPro.architecture, input_modalities: [] } };
    const vision = { ...wrenLite, architecture: { ...wrenLite.architecture, input_modalities: ['text', 'image'] } };
    await evidence.launch([quillMini, unknownVision, vision]);
    await openDashboard(page);
    await addConnector(page, team, 'open');
    await closeDashboard(page);
    await pickCatalogModel(page, quillMini);
    await enable(page, team);

    const chooser = page.waitForEvent('filechooser');
    await button(page, 'Add attachments').click();
    await (await chooser).setFiles({
        name: 'note.png', mimeType: 'image/png',
        buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSioAAAAASUVORK5CYII=', 'base64'),
    });
    await expect(page.getByRole('button', { name: 'Remove image' })).toBeVisible();
    await input(page).fill(question);
    await openComposerWarnings(page);
    const use = button(page, 'Use Wren Lite in this chat');
    await expect(use).toBeVisible();
    await expect(page.getByRole('dialog').getByText('This model can’t read images')).toBeVisible();
    await expect(offerNotice(page)).toContainText('can’t use Team Notes');
    await input(page).press('Enter');
    expect(evidence.requests).toHaveLength(0);
    await use.click();
    evidence.replies.push(completion('Saw your image and had Team Notes available.'));
    await button(page, 'Send message').click();
    await finished(page, 'Saw your image and had Team Notes available.');
    expect(evidence.requests).toHaveLength(1);
    expect(evidence.requests[0]!.model).toBe(vision.id);
    expect(evidence.requests[0]!.messages.at(-1)?.content).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'image_url' }),
    ]));
    expect(connectorNames(evidence.requests[0]!)).toHaveLength(1);
    evidence.verify();
});

type ComposerRead = 'preferences' | 'project';
type ComposerReadGate = Record<ComposerRead, { seen: number; released: boolean; resume: (() => void)[] }>;

for (const first of ['project', 'preferences'] as const) {
    test(`Model offer · ${first} can load first without releasing the draft`, async ({ page, evidence }) => {
        await evidence.launch([fixtureModel, quillMini, quillPro]);
        await openDashboard(page);
        await addConnector(page, team, 'open');
        await closeDashboard(page);
        evidence.replies.push(completion('This chat is saved.'));
        await send(page, 'Create a chat with project tools');
        await finished(page, 'This chat is saved.');
        const threadId = new URL(await currentThread(page)).pathname.split('/').at(-1)!;
        await pickCatalogModel(page, quillMini);
        await enable(page, team);
        const projectId = 'model-offer-project';
        await page.evaluate(async ({ threadId, projectId }) => {
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open('or3-db');
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            try {
                await new Promise<void>((resolve, reject) => {
                    const tx = db.transaction(['current_threads', 'current_projects'], 'readwrite');
                    const threads = tx.objectStore('current_threads');
                    const thread = threads.get(threadId);
                    thread.onsuccess = () => threads.put({ ...thread.result, project_id: projectId });
                    tx.objectStore('current_projects').put({ id: projectId, name: 'Model offer project', data: [],
                        created_at: 1, updated_at: 1, clock: 1, deleted: false });
                    tx.oncomplete = () => resolve();
                    tx.onabort = () => reject(tx.error);
                });
            } finally { db.close(); }
        }, { threadId, projectId });
        await page.addInitScript(({ threadId, projectId }) => {
            const gate: ComposerReadGate = {
                preferences: { seen: 0, released: false, resume: [] },
                project: { seen: 0, released: false, resume: [] },
            };
            Object.assign(window, { composerReadGate: gate });
            function hold(kind: ComposerRead, deliver: () => void) {
                gate[kind].seen++;
                if (gate[kind].released) deliver();
                else gate[kind].resume.push(deliver);
            }
            type Row = { name?: string } | undefined;
            type Hooks = { addFilter(name: string, filter: (row: Row) => Row | Promise<Row>): void };
            let hooks: Hooks | undefined;
            Object.defineProperty(window, '__NUXT_HOOKS__', {
                configurable: true,
                get: () => hooks,
                set(engine: Hooks) {
                    hooks = engine;
                    // The app's KV output filter runs after the read transaction.
                    engine.addFilter('db.kv.getByName:filter:output', row =>
                        row?.name === 'chat-tools:' + threadId
                            ? new Promise(resolve => hold('preferences', () => resolve(row)))
                            : row);
                },
            });
            const get = IDBObjectStore.prototype.get;
            IDBObjectStore.prototype.get = function (key) {
                const request = get.call(this, key);
                if (this.name === 'current_posts' && key === 'project-settings-' + projectId) {
                    const setter = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'onsuccess')!.set!;
                    Object.defineProperty(request, 'onsuccess', { set(deliver: (event: Event) => void) {
                        setter.call(request, (event: Event) => hold('project', () => deliver.call(request, event)));
                    } });
                }
                return request;
            };
        }, { threadId, projectId });
        await page.reload();
        const seen = (kind: ComposerRead) => page.evaluate(kind =>
            (window as unknown as { composerReadGate: ComposerReadGate }).composerReadGate[kind].seen, kind);
        const release = (kind: ComposerRead) => page.evaluate(async kind => {
            const read = (window as unknown as { composerReadGate: ComposerReadGate }).composerReadGate[kind];
            read.released = true;
            read.resume.splice(0).forEach(deliver => deliver());
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
        }, kind);
        const second = first === 'project' ? 'preferences' : 'project';
        await expect.poll(() => seen(first)).toBeGreaterThan(0);
        await expect.poll(() => seen(second)).toBeGreaterThan(0);
        await release(first);

        const before = evidence.requests.length;
        await input(page).fill(question);
        const submit = button(page, 'Send message');
        await expect(submit).toBeDisabled();
        await input(page).press('Enter');
        await expect(input(page)).toHaveText(question);
        expect(evidence.requests).toHaveLength(before);
        if (first === 'preferences') {
            await pickCatalogModel(page, quillPro);
            await expect(submit).toBeEnabled();
            await pickCatalogModel(page, quillMini);
            await expect(submit).toBeDisabled();
        }
        await release(second);
        await expect(submit).toBeEnabled();
        await submit.click();
        await expect(offerNotice(page)).toContainText('Quill Mini can’t use Team Notes.');
        await expect(button(page, 'Use Quill Pro in this chat')).toBeFocused();
        await expect(input(page)).toHaveText(question);
        expect(evidence.requests).toHaveLength(before);
        evidence.receipt.notes = { first, second, blockedProviderRequests: 0, preservedDraft: question };
        evidence.verify();
    });
}

// Opt in explicitly. Only the model is a fixture; discovery and the read go to Microsoft.
if (process.env.OR3_CONNECTORS_LIVE_PRESET === 'true') test('Preset · search Microsoft Learn from the generated site', async ({ page, evidence }) => {
    test.setTimeout(120_000);
    const service = 'Microsoft Learn';
    const url = 'https://learn.microsoft.com/api/mcp';
    const starter = 'Use Microsoft Learn to explain how Azure Blob Storage works.';
    const remote: { method: string; status: number; action?: string }[] = [];
    page.on('response', response => {
        if (response.url() !== url || response.request().method() !== 'POST') return;
        const rpc = response.request().postDataJSON();
        remote.push({ method: rpc.method, status: response.status(), action: rpc.params?.name });
    });
    evidence.receipt.notes.remote = remote;
    await evidence.launch();
    await expect(page.getByText('OpenRouter connected', { exact: true })).toBeHidden({ timeout: 20_000 });
    await openDashboard(page);
    const entry = dashboard(page).getByRole('button', { name: /Find answers in Microsoft documentation/ });
    await connectorScreenshots(page, 'static-preset', entry);
    await entry.click();
    await expect(dashboard(page).getByLabel('Name', { exact: true })).toHaveValue(service);
    await expect(dashboard(page).getByLabel('Web address', { exact: true })).toHaveValue(url);
    // The preset opens the same form; the person still confirms trust and connects.
    await dashboard(page).getByLabel('I trust this service', { exact: true }).check();
    await button(page, 'Connect Microsoft Learn').click();
    await expect(row(page, service).getByRole('combobox', { name: 'Search Microsoft documentation', exact: true })).toHaveText('Runs automatically');
    for (const label of ['Find code examples', 'Read a documentation page']) {
        const action = row(page, service).getByRole('combobox', { name: label, exact: true });
        if (await action.count()) {
            await choosePermission(action, 'off');
        }
    }
    await expect(row(page, service).getByText('Not used yet')).toBeVisible();
    await closeDashboard(page);
    await picker(page);
    const toggle = grant(page, service);
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await connectorScreenshots(page, 'static-picker', toggle, () => picker(page));
    if (!await toggle.isVisible()) await picker(page);
    await toggle.click();
    await expect(toggle).toBeChecked();
    await button(page, 'Close chat settings').click();
    await expect(input(page)).toHaveText(starter);
    expect(evidence.requests).toHaveLength(0);
    evidence.replies.push(async (route, body) => {
        const names = connectorNames(body);
        expect(names).toHaveLength(1);
        await route.fulfill({ contentType: 'text/event-stream', body: toolResponse([{
            name: names[0]!, id: 'docs-search', args: JSON.stringify({ query: 'Azure Blob Storage overview' }),
        }]) });
    }, completion('Finished the documentation search.'));
    await button(page, 'Send message').click();
    await finished(page, 'Finished the documentation search.');
    expect(remote.filter(item => item.method === 'tools/call')).toEqual([
        { method: 'tools/call', status: 200, action: 'microsoft_docs_search' },
    ]);
    expect(JSON.stringify(evidence.requests.at(-1)?.messages.at(-1)?.content)).toContain('learn.microsoft.com');
    const source = page.locator('[data-tool-card^="or3_connector_"] details').first();
    await source.locator('summary').click();
    await expect(source.getByRole('link').first()).toHaveAttribute('href', /^https:\/\/learn\.microsoft\.com\//);
    await expect(source.locator('p')).not.toContainText(/#{1,6} |"contentUrl"/);
    expect((await source.locator('p').innerText()).length).toBeLessThanOrEqual(320);

    const usedAt = () => page.evaluate(endpoint => {
        const entry = Object.keys(localStorage).filter(key => key.startsWith('or3.connectors.'))
            .map(key => JSON.parse(localStorage.getItem(key)!)).find(item => item.url === endpoint);
        return entry?.lastUsedAt as number | null;
    }, url);
    const before = await usedAt();
    expect(before).toBeGreaterThan(0);
    await openDashboard(page);
    const tested = page.waitForResponse(r => r.url() === url && r.request().postDataJSON()?.method === 'tools/list');
    await testFromList(page, 'Microsoft Learn');
    await tested;
    await expect(row(page, service).getByText('Checking Microsoft Learn')).toHaveCount(0);
    expect(await usedAt()).toBe(before);
    await expect(row(page, service).locator('time')).toHaveAttribute('datetime', new Date(before!).toISOString());
    await connectorScreenshots(page, 'static-dashboard', button(page, 'Configure Microsoft Learn'));
    evidence.receipt.notes.lastUsedAtBeforeAndAfterTest = [before, await usedAt()];
    await closeDashboard(page);
    await input(page).fill('Keep this draft.');
    await picker(page);
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await button(page, 'Close chat settings').click();
    await expect(input(page)).toHaveText('Keep this draft.');
    evidence.verify();
});

test('Preset · split panes wait for restored drafts and preserve edits', async ({ page, evidence }) => {
    const service = 'Microsoft Learn';
    const starter = 'Use Microsoft Learn to explain how Azure Blob Storage works.';
    await page.route('https://learn.microsoft.com/api/mcp', async route =>
        route.fulfill({ response: await route.fetch({ url: fixtures.open }) }));
    await page.setViewportSize({ width: 1440, height: 960 });
    await evidence.launch();
    await openDashboard(page);
    await dashboard(page).getByRole('button', { name: /Find answers in Microsoft documentation/ }).click();
    await dashboard(page).getByLabel('I trust this service', { exact: true }).check();
    await button(page, 'Connect Microsoft Learn').click();
    await expect(row(page, service).getByRole('combobox', { name: 'Search notes' })).toHaveText('Runs automatically');
    await closeDashboard(page);
    const panes = page.locator('.chat-container-root:visible');
    const pane = (index: number) => panes.nth(index);
    const editor = (index: number) => pane(index).getByRole('textbox', { name: 'Message input' });
    // Clear with keys, as a person does; fill('') can empty the DOM without the editor seeing it.
    const clear = async (index: number) => {
        await editor(index).click();
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.press('Backspace');
        await expect(editor(index)).toHaveText('');
    };
    const toggle = async (index: number, on: boolean) => {
        await pane(index).getByRole('button', { name: 'Settings', exact: true }).click();
        await button(page, /^Plugins & Connectors/).click();
        const control = grant(page, service);
        await expect(control).toBeEnabled();
        if (on && await control.isChecked()) {
            await control.click();
            await expect(control).not.toBeChecked();
        }
        if (await control.isChecked() !== on) await control.click();
        await expect(control).toBeChecked({ checked: on });
        await button(page, 'Close chat settings').click();
        await expect(control).toBeHidden();
    };
    const chooser = page.waitForEvent('filechooser');
    await button(page, 'Add attachments').click();
    await (await chooser).setFiles({ name: 'saved.png', mimeType: 'image/png',
        buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSioAAAAASUVORK5CYII=', 'base64') });
    await expect(button(page, 'Remove image')).toBeVisible();
    const pasteBlock = (text: string) => editor(0).evaluate((element, value) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', value.repeat(330));
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, text);
    await pasteBlock('saved paragraph ');
    await expect(button(page, 'Remove text block')).toBeVisible();
    await button(page, 'New split').click();
    await expect(panes).toHaveCount(2);
    // Hold the delivery of the real IndexedDB read until both pickers have saved their choices.
    await page.addInitScript(() => {
        const get = IDBIndex.prototype.getAll;
        const gate = Promise.withResolvers<void>();
        IDBIndex.prototype.getAll = function (...args: Parameters<typeof get>) {
            const draftRead = this.objectStore.name === 'current_workspace_tab_drafts';
            if (draftRead && sessionStorage.getItem('fixture-draft-read') === 'failed')
                throw new DOMException('Draft read interrupted', 'AbortError');
            const request = get.apply(this, args);
            if (draftRead) {
                request.addEventListener('success', event => {
                    event.stopImmediatePropagation();
                    document.documentElement.dataset.draftRead = 'held';
                    void gate.promise.then(() => request.onsuccess?.call(request, event));
                }, { once: true });
            }
            return request;
        };
        window.addEventListener('release-draft-read', () => gate.resolve(), { once: true });
    });
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-draft-read', 'held');
    await expect(panes).toHaveCount(2);
    await toggle(0, true);
    await toggle(1, true);
    await expect(editor(0)).toHaveText('');
    await expect(editor(1)).toHaveText('');
    await editor(0).fill('Edited while my saved files were loading');
    await pasteBlock('new paragraph ');
    await editor(1).focus();
    await page.keyboard.insertText('   ');
    const leadingSpaces = () => editor(1).evaluate(el => el.textContent?.replaceAll('\u00a0', ' '));
    expect(await leadingSpaces()).toBe('   ');
    await page.evaluate(() => window.dispatchEvent(new Event('release-draft-read')));
    await expect(pane(0).getByRole('button', { name: 'Remove image' })).toBeVisible();
    await expect(pane(0).getByRole('button', { name: 'Remove text block' })).toHaveCount(2);
    await expect(editor(0)).toHaveText('Edited while my saved files were loading');
    expect(await leadingSpaces()).toBe('   ');
    await clear(0);
    await toggle(0, false);
    await toggle(0, true);
    await expect(editor(0)).toHaveText('');
    // Repeat with an empty destination and check that the other pane stays untouched.
    await toggle(1, false);
    await clear(1);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-draft-read', 'held');
    await toggle(1, true);
    await expect(editor(1)).toHaveText('');
    await page.evaluate(() => window.dispatchEvent(new Event('release-draft-read')));
    await expect(editor(1)).toHaveText(starter);
    await expect(editor(0)).toHaveText('');
    await expect(pane(0).getByRole('button', { name: 'Remove image' })).toBeVisible();
    await expect(pane(0).getByRole('button', { name: 'Remove text block' })).toHaveCount(2);
    const starterInEmptyPane = await editor(1).innerText();
    // A failed read cannot establish emptiness. The saved text comes back on a successful retry.
    await toggle(0, false);
    const restoredText = 'Draft saved before an interrupted read';
    await editor(0).fill(restoredText);
    await page.evaluate(() => sessionStorage.setItem('fixture-draft-read', 'failed'));
    await page.reload();
    const retry = button(page, 'Retry restore');
    await expect(retry.first()).toBeVisible();
    await toggle(0, true);
    await expect(editor(0)).toHaveText('');
    await page.evaluate(() => {
        sessionStorage.removeItem('fixture-draft-read');
        window.dispatchEvent(new Event('release-draft-read'));
    });
    for (let remaining = await retry.count(); remaining > 0; remaining--) {
        await retry.first().click();
        await expect(retry).toHaveCount(remaining - 1);
    }
    await expect(editor(0)).toHaveText(restoredText);
    await expect(pane(0).getByRole('button', { name: 'Remove image' })).toBeVisible();
    await expect(pane(0).getByRole('button', { name: 'Remove text block' })).toHaveCount(2);
    evidence.receipt.notes = { panes: 2, delayedReads: 2, restoredImage: true, savedAndNewTextBlocks: 2,
        concurrentEdits: ['Edited while my saved files were loading', '   '], starterInEmptyPane, recoveredAfterFailedRead: restoredText };
    evidence.verify();
});
