import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { registerAccount } from './fixtures/workspace-chat-home-account';

/**
 * The Agents widget on Home, with the pretend computer from packages/agent-link. This file's name keeps it
 * after the calendar one, which has to install its plugin before any other file here uses it.
 */

test.skip(process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true', 'Use the disposable SQLite and filesystem workspace cloud runner with --chat-home.');
test.describe.configure({ timeout: 150_000 });
test.use({ viewport: { width: 1280, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });

type StandIns = { or3StandIns: { host: { agents: { bindings: { status: string }[]; connect(key: string): void; reset(): void } } } };
const agentsBlock = { kind: 'widget', pluginId: 'or3-agents', widgetId: 'agents' };
/** Everything about the pretend agents and their computer that belongs to one person. */
const personal = /codex|hermes|office mac|binding-|spinach|plan the garden/i;

const layout = {
    version: 1,
    rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks: [
        { id: 'title', kind: 'heading', text: 'Good to see you' }, { id: 'agents', ...agentsBlock }, { id: 'chat', kind: 'action', actionId: 'start-chat' },
    ] }] }],
    grid: [{ id: 'title', x: 0, y: 0, w: 12, h: 1 }, { id: 'agents', x: 0, y: 1, w: 12, h: 3 }, { id: 'chat', x: 0, y: 4, w: 12, h: 2 }],
};

let problems: string[] = [];
/** What left for the server, except from the pretend computer, which lives in the page. */
let sent: string[] = [];
function listen(page: Page) {
    page.on('pageerror', error => problems.push(error.message));
    page.on('console', message => { if (/\[Vue warn\]|Hydration/.test(message.text())) problems.push(message.text()); });
    page.on('request', request => sent.push(request.url() + ' ' + (request.postData() ?? '')));
}
test.beforeEach(({ page }) => {
    problems = [];
    sent = [];
    listen(page);
});
test.afterEach(() => {
    expect(problems).toEqual([]);
    expect(sent.filter(request => personal.test(request))).toEqual([]);
});

const originOf = (info: TestInfo) => new URL(info.project.use.baseURL!).origin;
/** Works behind an open dialog too. */
const press = (page: Page, name: string) => page.locator('details[aria-label^="Stand-ins"] button').getByText(name, { exact: true }).evaluate((button: HTMLElement) => button.click());
const widget = (page: Page) => page.getByRole('region', { name: 'Agents', exact: true });
const shot = async (page: Page, info: TestInfo, name: string) => {
    const path = info.outputPath(name + '.png');
    await page.screenshot({ path, animations: 'disabled', style: '[id^="nuxt-devtools"], nuxt-devtools-frame, details[aria-label^="Stand-ins"] { display: none !important; }' });
    await info.attach(name, { path, contentType: 'image/png' });
};
/** Where everything on Home is, to notice anything that moves. */
const places = (page: Page) => page.locator('.home-grid-tile').evaluateAll(tiles => tiles.map(tile => {
    const { x, y, width, height } = tile.getBoundingClientRect();
    return [x, y, width, height].map(Math.round);
}));

async function saved(page: Page) {
    const { session } = await (await page.request.get('/api/auth/session')).json();
    return (await page.request.get('/api/workspaces/home?workspaceId=' + session.workspace.id)).json();
}
async function publish(page: Page, origin: string, startScreen = layout) {
    const { session } = await (await page.request.get('/api/auth/session')).json();
    const response = await page.request.post('/api/workspaces/home', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' },
        data: { workspaceId: session.workspace.id, revision: (await saved(page)).revision, layout: startScreen },
    });
    expect(response.ok(), await response.text()).toBe(true);
    return session.workspace.id as string;
}
async function open(page: Page, kind: 'desktop' | 'linked') {
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    await page.goto('/chat?or3-agents=' + kind, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('textbox', { name: 'Message input', exact: true })).toBeVisible({ timeout: 60_000 });
    await page.waitForFunction(() => 'or3StandIns' in window);
}
async function allowAgents(page: Page, origin: string) {
    const headers = { origin, 'x-or3-admin-intent': 'admin' };
    await page.request.post('/api/admin/auth/login', { headers, data: { username: 'workspace-e2e-admin', password: 'DisposableAdminE2e!123' } });
    const response = await page.request.post('/api/admin/agents-policy', { headers, data: { experimentalAgentsEnabled: true } });
    expect(response.ok(), await response.text()).toBe(true);
}
const turnOff = (page: Page) => page.evaluate(async () => {
    const source = '/_nuxt/composables/agents/useAgentAccess.ts';
    await (await import(/* @vite-ignore */ source)).useAgentAccess().setUserEnabled(false);
});
/** The Mac app's window turns Agents on the first time it opens. These people turned them off again. */
async function openWithoutAgents(page: Page) {
    await open(page, 'desktop');
    await page.waitForFunction(() => localStorage.getItem('or3:desktop:agents-on'));
    await turnOff(page);
}

test('an owner adds Agents to Home, sharing only that it is there', async ({ page }, info) => {
    const origin = originOf(info);
    await registerAccount(page.request, origin);
    await openWithoutAgents(page);
    const editor = page.getByRole('region', { name: 'Customize start screen', exact: true });
    const picker = page.getByRole('dialog', { name: 'Add widget', exact: true });
    const choice = picker.getByRole('button', { name: /^Agents/ });
    const customize = async () => {
        await page.getByRole('button', { name: 'Customize start screen', exact: true }).click();
        await editor.getByRole('button', { name: 'Add widget', exact: true }).click();
        await expect(picker.getByRole('button', { name: /^Heading/ })).toBeVisible();
    };

    await customize();
    await expect(choice).toHaveCount(0);
    // Turning Agents on is enough. Nothing has to be opened again.
    await press(page, 'Turn on Agents');
    await choice.click();
    const list = editor.locator('.home-agents[data-view="agents"]');
    await expect(list.locator('.agent-identity__name')).toHaveText(['Codex', 'Hermes']);
    await expect(list.locator('button, .harness-badge, .agent-identity__preview, [data-agent]')).toHaveCount(0);
    await expect(list).not.toContainText('Peas, spinach');
    await shot(page, info, '01-editor');
    await editor.getByRole('button', { name: 'Preview', exact: true }).click();
    const sample = editor.locator('.home-agents[data-view="sample"]');
    await expect(sample.locator('.agent-identity__name')).toHaveText(['Codex', 'Hermes', 'OpenClaw']);
    await expect(sample.locator('button, .harness-badge')).toHaveCount(0);
    await editor.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(list.locator('.agent-identity__name')).toHaveText(['Codex', 'Hermes']);
    await editor.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(editor).toHaveCount(0);
    const { layout: published } = await saved(page);
    const block = published.rows.flatMap((row: typeof layout.rows[0]) => row.cells.flatMap(cell => cell.blocks)).find((item: { pluginId?: string }) => item.pluginId === 'or3-agents');
    expect(block).toEqual({ id: expect.any(String), ...agentsBlock });
    expect(JSON.stringify(published)).not.toMatch(personal);

    // Back on Home they are the owner's own, and open as they do in the sidebar.
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    const codex = widget(page).getByRole('button', { name: /^Codex/ });
    await expect(codex).toContainText('Peas, spinach', { timeout: 60_000 });
    await shot(page, info, '02-home');
    await codex.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.agent-chat, [data-agent-chat]').or(page.getByText('Wait until May for tomatoes', { exact: false })).first()).toBeVisible();
    await expect(page.getByRole('tab', { name: /Plan the garden/ }).or(page.getByText('Plan the garden')).first()).toBeVisible();
    await shot(page, info, '03-latest-chat');
});

test('three agents fit a short row or a compact inset list in Customize and on Home', async ({ page }, info) => {
    const origin = originOf(info);
    await registerAccount(page.request, origin);
    await publish(page, origin, {
        ...layout,
        grid: layout.grid.map(tile => tile.id === 'agents' ? { ...tile, fixed: true, h: 2 } : tile),
    });
    await openWithoutAgents(page);
    await page.evaluate(() => { (window as unknown as StandIns).or3StandIns.host.agents.connect('openclaw'); });
    await press(page, 'Turn on Agents');

    // The editor's personal list is inert. Scope it separately from the Home behind it.
    const editor = page.getByRole('region', { name: 'Customize start screen', exact: true });
    const check = async (editing: boolean, lines: number) => {
        const list = editing ? editor.locator('.home-agents[data-view="agents"]') : widget(page);
        await expect(list.locator('.agent-avatar')).toHaveCount(3);
        await expect(list.locator('.harness-badge')).toHaveCount(0);
        await expect.poll(() => list.evaluate(section => {
            const tile = section.closest('.home-grid-tile')!;
            const card = section.closest('.workspace-chat-home-widget')!;
            const scroll = tile.querySelector('.tile-scroll')!;
            const birds = Array.from(section.querySelectorAll('.agent-avatar'), bird => bird.getBoundingClientRect());
            const rows = Array.from(section.querySelectorAll<HTMLElement>('.home-agents__row'));
            const first = rows[0]!.getBoundingClientRect();
            const last = rows.at(-1)!.getBoundingClientRect();
            const box = tile.getBoundingClientRect();
            return {
                inset: first.left - box.left >= 9 && box.right - last.right >= 9
                    && (section.clientHeight < 48 || (first.top - box.top >= 5 && box.bottom - last.bottom >= 5)),
                compact: rows.every(row => row.offsetHeight >= 40 && row.offsetHeight <= 60),
                lines: new Set(birds.map(bird => Math.round(bird.top))).size,
                columns: new Set(birds.map(bird => Math.round(bird.left))).size,
                centered: Math.abs(birds[0]!.top + birds.at(-1)!.bottom - box.top - box.bottom) < 3,
                fills: Math.abs(card.getBoundingClientRect().height - box.height) < 1,
                fits: [scroll, card, section].every(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth),
            };
        })).toEqual({ inset: true, compact: true, lines, columns: lines === 1 ? 3 : 1, centered: true, fills: true, fits: true });
    };
    await check(false, 1);
    const firstAgent = widget(page).locator('button[data-agent]').first();
    await expect(firstAgent).not.toHaveAttribute('title');
    await firstAgent.hover();
    await shot(page, info, '01-short');
    await page.getByRole('button', { name: 'Customize start screen', exact: true }).click();
    const tile = editor.locator('.home-grid-tile[data-block="agents"]');
    await check(true, 1);
    await tile.locator('.tile-hit').click();
    const bottom = tile.locator('[data-edge="bottom"]');
    await bottom.press('ArrowUp');
    await check(true, 1);
    await bottom.press('ArrowDown');
    await bottom.press('ArrowDown');
    await check(true, 3);
    // More space should never stretch a button into a full third of the card.
    await bottom.press('ArrowDown');
    await bottom.press('ArrowDown');
    await check(true, 3);
    await shot(page, info, '02-tall-editor');
    await editor.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(editor).toHaveCount(0);
    await check(false, 3);
    await firstAgent.hover();
    await shot(page, info, '03-tall');
});

test('turning Agents off closes its place on an open Home', async ({ page }, info) => {
    const origin = originOf(info);
    await registerAccount(page.request, origin);
    await publish(page, origin);
    await openWithoutAgents(page);
    const home = page.getByRole('region', { name: 'Workspace start screen' });
    // Even its owner sees no gap and no missing app.
    await expect(widget(page)).toHaveCount(0);
    await expect(home.locator('.home-grid-tile')).toHaveCount(2);
    await expect(home.getByText('This app is no longer available.')).toHaveCount(0);
    const without = await places(page);
    await shot(page, info, '01-off');
    await press(page, 'Turn on Agents');
    await expect(widget(page).getByRole('button', { name: /^Hermes/ })).toBeEnabled();
    expect((await places(page)).at(-1)![1]).toBeGreaterThan(without.at(-1)![1]!);
    await turnOff(page);
    await expect(widget(page)).toHaveCount(0);
    await expect(async () => expect(await places(page)).toEqual(without)).toPass();
    expect(await page.evaluate(() => localStorage.getItem('or3:agents:home-room'))).toBeNull();
});

test('a linked device stays calm while its computer sleeps, drops or locks', async ({ page }, info) => {
    const origin = originOf(info);
    await registerAccount(page.request, origin);
    await allowAgents(page, origin);
    await publish(page, origin);
    await open(page, 'linked');
    await press(page, 'Turn on Agents');
    await expect(widget(page).getByRole('button', { name: 'Link your device' })).toBeVisible();
    await press(page, 'Link your device');
    await press(page, 'Link to the first computer');
    await page.getByRole('alertdialog').getByRole('button').last().evaluate((button: HTMLElement) => button.click());
    await expect(widget(page).getByRole('button', { name: 'Finish' })).toBeVisible();
    await press(page, 'Set up PIN 493817');
    const codex = widget(page).getByRole('button', { name: /^Codex/ });
    const hermes = widget(page).getByRole('button', { name: /^Hermes/ });
    await expect(codex).toBeEnabled();
    const still = await places(page);
    const settled = async () => expect(await places(page)).toEqual(still);

    await page.evaluate(() => {
        const { agents } = (window as unknown as StandIns).or3StandIns.host;
        agents.bindings[1]!.status = 'offline';
        agents.reset();
    });
    await expect(hermes).toBeDisabled();
    await expect(hermes).toContainText('Offline');
    await expect(codex).toBeEnabled();
    await settled();
    await press(page, 'Go to sleep');
    await expect(codex).toContainText('Asleep');
    await expect(codex).toBeDisabled();
    await settled();
    await shot(page, info, '01-asleep');
    await press(page, 'Wake up');
    await expect(codex).toBeEnabled({ timeout: 30_000 });
    await settled();

    await press(page, 'End unlocked time');
    const unlock = widget(page).getByRole('button', { name: 'Unlock' });
    await expect(unlock).toBeVisible();
    await expect(widget(page)).not.toContainText(personal);
    await settled();
    await shot(page, info, '02-locked');
    // A PIN is typed on the Agents page, not on Home.
    await unlock.click();
    await expect(page.getByText('Locked. You can still read.')).toBeVisible();
    await press(page, 'Unlock');
    await expect(codex).toBeEnabled();
    await settled();
    await press(page, 'Remove the device');
    await expect(widget(page).getByRole('button', { name: 'Link your device' })).toBeVisible();
    await settled();
});

test('a member without agents never notices the owner’s widget', async ({ page, browser }, info) => {
    const origin = originOf(info);
    await registerAccount(page.request, origin);
    await allowAgents(page, origin);
    const workspaceId = await publish(page, origin);
    const context = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
        const member = await context.newPage();
        listen(member);
        await registerAccount(member.request, origin);
        const { session } = await (await member.request.get('/api/auth/session')).json();
        const enrolled = await page.request.post('/api/admin/workspace/members/upsert', {
            headers: { origin, 'x-or3-admin-intent': 'admin' },
            data: { workspaceId, emailOrProviderId: session.providerUserId, provider: 'basic-auth', role: 'viewer' },
        });
        expect(enrolled.ok(), await enrolled.text()).toBe(true);
        const switched = await member.request.post('/api/workspaces/active', { headers: { origin, 'x-or3-cloud-intent': 'mutation' }, data: { id: workspaceId } });
        expect(switched.ok(), await switched.text()).toBe(true);
        await openWithoutAgents(member);
        await expect(member.locator('.home-grid-tile[data-kind="widget"]')).toHaveCount(0);
        await expect(member.getByRole('heading', { name: 'Good to see you' })).toBeVisible();
        await expect(member.getByText('This app is no longer available.')).toHaveCount(0);
        await shot(member, info, '01-member');
        // With their own agents they read chats, and view-only access starts none.
        await press(member, 'Turn on Agents');
        await expect(widget(member).getByRole('button', { name: /^Codex/ })).toBeEnabled();
        await expect(widget(member).getByRole('button', { name: /^Hermes/ })).toBeDisabled();
        await expect(widget(member)).toContainText('No chats yet');
        await shot(member, info, '02-view-only');
    } finally {
        await context.close();
    }
});
