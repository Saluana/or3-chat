import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { registerAccount } from './fixtures/workspace-chat-home-account';

/**
 * The Mac app's Agents panel, and renaming an agent, with the pretend computer from packages/agent-link. The
 * panel is this same app at the size the Mac shell gives it, over a pretend workspace that says how it looks.
 */

test.skip(process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true', 'Run the disposable workspace cloud harness with --chat-home.');
test.use({ colorScheme: 'light', reducedMotion: 'reduce', deviceScaleFactor: 2 });
test.describe.configure({ timeout: 150_000 });

const PANEL = { width: 640, height: 640 };
type Look = { mode: string; theme?: string } | null;
type StandIns = { or3StandIns: {
    bridge: { setLook(look: Look): void; server(request: { action: string }): Promise<unknown> };
    host: { agents: {
        bindings: { agentKey: string; displayName: string }[];
        threads: { id: string; title: string; createdAt: number; updatedAt: number }[];
        reset(): void;
    } };
} };

async function open(page: Page, info: TestInfo) {
    await registerAccount(page.request, new URL(info.project.use.baseURL!).origin);
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    // What the Mac app may have saved for itself before it had a workspace to match.
    await page.addInitScript(() => localStorage.setItem('theme', 'light'));
    await page.goto('/chat?or3-agents=desktop', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('textbox', { name: 'Message input', exact: true })).toBeVisible({ timeout: 60_000 });
    await page.waitForFunction(() => 'or3StandIns' in window);
    await page.locator('details[aria-label^="Stand-ins"] button').getByText('Turn on Agents', { exact: true })
        .evaluate((button: HTMLElement) => button.click());
    // Only this test has these. They float over the page, so they would take clicks meant for the panel.
    await page.addStyleTag({ content: '[id^="nuxt-devtools"], nuxt-devtools-frame, details[aria-label^="Stand-ins"] { display: none !important; }' });
    await expect(page.locator('details[aria-label^="Stand-ins"]')).toBeHidden();
}
const setLook = (page: Page, look: Look) => page.evaluate(next =>
    (window as unknown as StandIns).or3StandIns.bridge.setLook(next), look);
/** What the shell does when the workspace asks for its agents. */
async function openPanel(page: Page, look: Look) {
    await page.setViewportSize(PANEL);
    await page.evaluate(async next => {
        const { bridge } = (window as unknown as StandIns).or3StandIns;
        await bridge.server({ action: 'signIn' });
        bridge.setLook(next);
        location.hash = 'or3-mac=agents&server';
    }, look);
    const panel = page.locator('.desktop-screen--panel');
    await expect(panel.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(row(panel, 'Codex')).toBeVisible();
    await expect(panel.locator('[data-link-device]')).toBeVisible();
    return panel;
}
const row = (panel: Locator, name: string) => panel.getByRole('article', { name, exact: true });
const names = (page: Page) => page.evaluate(() => {
    const { agents } = (window as unknown as StandIns).or3StandIns.host;
    return { codex: agents.bindings.find(item => item.agentKey === 'codex')!.displayName, chats: agents.threads.map(item => item.title) };
});
async function shot(page: Page, info: TestInfo, name: string) {
    const path = info.outputPath(name + '.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach(name, { path, contentType: 'image/png' });
}
/** 0 to 255, from what is really painted in the panel's empty corner. */
const brightness = (panel: Locator) => panel.evaluate(el => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d')!;
    context.fillStyle = getComputedStyle(el).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
    return (red! + green! + blue!) / 3;
});
/** As laid out. The workspace zooms its whole page a little on wide screens, and a bounding box includes that. */
const size = (control: Locator) => control.evaluate((el: HTMLElement) => [el.offsetWidth, el.offsetHeight] as const);

const LONG = 'Compare every raised bed kit we looked at last spring, with prices and delivery times';
/** Older chats with Codex, beside the one the pretend computer starts with. */
const addChats = (page: Page, titles: string[]) => page.evaluate(added => {
    const { agents } = (window as unknown as StandIns).or3StandIns.host;
    const first = agents.threads.find(item => item.title === 'Plan the garden')!;
    added.forEach((title, index) => {
        const time = first.updatedAt - (index + 1) * 86_400_000;
        agents.threads.push({ ...first, id: 'or3-agent-' + crypto.randomUUID(), title, createdAt: time, updatedAt: time });
    });
    agents.reset();
}, titles);
/** Where an open list of chats is painted, in its own unzoomed pixels from its top left corner. */
const layout = (history: Locator) => history.evaluate((el: HTMLElement) => {
    const box = el.getBoundingClientRect();
    const scale = box.width / el.offsetWidth;
    const place = (target: Element) => {
        const { left, right, top, bottom } = target.getBoundingClientRect();
        return {
            left: (left - box.left) / scale, right: (right - box.left) / scale,
            top: (top - box.top) / scale, bottom: (bottom - box.top) / scale,
        };
    };
    const all = (selector: string) => [...el.querySelectorAll(selector)].map(place);
    return {
        width: el.offsetWidth,
        overflow: [el, el.closest('.overflow-y-auto')!].map(item => item.scrollWidth - item.clientWidth),
        avatar: place(el.parentElement!.querySelector('.agent-avatar')!),
        name: place(el.parentElement!.querySelector('.agent-identity__name')!),
        titleBoxes: all('.history-open > [title]'),
        rows: all('.history-row'), times: all('.history-open > .tabular-nums'), menus: all('[data-thread-menu]'),
        titles: [...el.querySelectorAll('.history-open > [title]')].map(item => {
            const text = item.querySelector('.truncate')!;
            return { text: text.textContent!.trim(), full: item.getAttribute('title'), cut: text.scrollWidth > text.clientWidth };
        }),
    };
});

test('the Agents panel matches the workspace, dark or light, with compact controls', async ({ page }, info) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page, info);
    const panel = await openPanel(page, { mode: 'dark', theme: 'blank' });
    await expect(page.locator('html')).toHaveClass(/(^|\s)dark(\s|$)/);
    await expect.poll(() => brightness(panel)).toBeLessThan(80);
    await shot(page, info, '01-dark');

    const codex = row(panel, 'Codex');
    await codex.locator('[data-details]').click();
    await expect(codex.locator('[data-rename-agent]')).toHaveText('Rename agent');
    await shot(page, info, '02-dark-open-row');
    // The panel is as narrow as a phone, and its controls are still the size they are in the workspace.
    for (const control of [
        codex.getByRole('button', { name: 'Open chat with Codex', exact: true }),
        codex.locator('[data-rename-agent]'), codex.locator('[data-change-bird]'), codex.locator('[data-disconnect]'),
        panel.locator('[data-link-device]'),
    ]) expect((await size(control))[1], await control.innerText()).toBe(32);
    for (const control of [codex.locator('[data-details]'), panel.locator('[data-settings]'), panel.locator('[data-workspace]')])
        expect(await size(control)).toEqual([32, 32]);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

    await setLook(page, { mode: 'light', theme: 'blank' });
    await expect(page.locator('html')).toHaveClass(/(^|\s)light(\s|$)/);
    await expect.poll(() => brightness(panel)).toBeGreaterThan(220);
    await shot(page, info, '03-light');
    // A page can't choose anything but a name.
    await setLook(page, { mode: 'dark', theme: 'x;}body{color:red' });
    await expect.poll(() => brightness(panel)).toBeGreaterThan(220);
    await setLook(page, { mode: 'dark' });
    await expect.poll(() => brightness(panel)).toBeLessThan(80);
    expect(await page.evaluate(() => localStorage.getItem('theme')), 'the app’s own choice is untouched').toBe('light');
});

test('renaming an agent in the panel keeps its chats’ titles', async ({ page }, info) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page, info);
    const panel = await openPanel(page, { mode: 'dark', theme: 'blank' });
    const before = await names(page);
    expect(before.codex).toBe('Codex');
    expect(before.chats).toContain('Plan the garden');

    await row(panel, 'Codex').locator('[data-details]').click();
    const rename = panel.getByRole('button', { name: 'Rename agent Codex', exact: true });
    await rename.click();
    const field = panel.getByRole('textbox', { name: 'Agent name', exact: true });
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('Codex');
    await shot(page, info, '01-rename');
    await field.fill('Not this');
    await field.press('Escape');
    await expect(field).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(rename).toBeFocused();
    expect(await names(page)).toEqual(before);

    await rename.click();
    await field.fill('Reviewer');
    await field.press('Enter');
    const renamed = row(panel, 'Reviewer');
    await expect(renamed).toContainText('Codex · Connected');
    await expect(panel.getByRole('button', { name: 'Rename agent Reviewer', exact: true })).toBeFocused();
    expect(await names(page)).toEqual({ codex: 'Reviewer', chats: before.chats });
    await shot(page, info, '02-renamed');
});

test('the sidebar’s agent buttons are square, and the agent is renamed in its chat settings', async ({ page }, info) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page, info);
    await addChats(page, ['Fix the watering timer', LONG, 'Seed order', 'What to do about slugs']);
    const before = await names(page);
    await page.getByRole('button', { name: 'Agents', exact: true }).first().click();
    const add = page.getByRole('button', { name: 'New chat with Codex', exact: true });
    const more = page.getByRole('button', { name: 'Conversations with Codex', exact: true });
    await expect(add).toBeVisible({ timeout: 30_000 });
    for (const control of [add, more]) expect(await size(control)).toEqual([32, 32]);
    await add.hover();
    await shot(page, info, '01-sidebar-hover');
    await more.click();
    const history = page.locator('.agent-history');
    await expect(history).toContainText('Plan the garden');
    await expect(history.locator('.history-row')).toHaveCount(5);
    await expect(page.getByRole('button', { name: /^Rename agent/ })).toHaveCount(0);
    await page.mouse.move(1000, 850);
    await shot(page, info, '02-sidebar-open-row');
    await history.locator('..').screenshot({ path: info.outputPath('sidebar-detail.png'), animations: 'disabled' });

    // Titles line up with the agent name. The picture column stays clear.
    const { width, overflow, avatar, name, titleBoxes, rows, times, menus, titles } = await layout(history);
    expect(titleBoxes).toHaveLength(5);
    for (const title of titleBoxes) expect(Math.abs(title.left - name.left)).toBeLessThan(1);
    for (const item of rows) {
        expect(item.left).toBeGreaterThan(avatar.right);
        expect(item.left).toBeLessThan(name.left);
        expect(item.right).toBeLessThanOrEqual(width + 0.5);
        expect(Math.abs(item.bottom - item.top - (rows[0]!.bottom - rows[0]!.top))).toBeLessThan(1);
    }
    for (const column of [times, menus]) {
        expect(column).toHaveLength(5);
        for (const item of column) expect(Math.abs(item.right - column[0]!.right)).toBeLessThan(1);
    }
    expect(Math.max(...overflow)).toBeLessThanOrEqual(0);
    // Which others fit depends on the font and the width of the times. Any that don't can still be read in full.
    expect(titles).toHaveLength(5);
    for (const { text, full } of titles) expect(full).toBe(text);
    expect(titles.find(item => item.full === LONG)?.cut).toBe(true);
    expect(titles.find(item => item.full === 'Seed order')?.cut).toBe(false);

    await history.locator('.history-open').filter({ hasText: 'Plan the garden' }).click();
    // Home's composer has a Settings button too, and stays until the agent's chat has taken its place.
    const chat = page.getByRole('tabpanel', { name: 'Plan the garden', exact: true });
    await expect(chat.getByText('What can I plant in April?', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(chat.getByRole('button', { name: /^Codex model/ })).toBeVisible({ timeout: 15_000 });
    await expect(chat.locator('.agent-name')).toHaveCount(0);
    await shot(page, info, 'agent-chat');
    const openSettings = chat.getByRole('button', { name: 'Agent settings', exact: true });
    await expect(openSettings).toHaveCount(1);
    await openSettings.click();
    const settings = page.locator('.agent-settings');
    await expect(settings).toBeVisible({ timeout: 15_000 });
    const mute = settings.getByRole('switch', { name: 'Mute notifications' });
    await expect(mute).toHaveAttribute('aria-checked', 'false');
    await settings.locator('label', { hasText: 'Mute notifications' }).click();
    await expect(mute).toHaveAttribute('aria-checked', 'true');
    await mute.click();
    await expect(mute).toHaveAttribute('aria-checked', 'false');
    await settings.getByRole('button', { name: 'Rename agent', exact: true }).click();
    await settings.getByRole('textbox', { name: 'Agent name', exact: true }).fill('Reviewer');
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(settings.getByRole('heading', { name: 'Reviewer', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'New chat with Reviewer', exact: true })).toBeAttached();
    await expect(history).toContainText('Plan the garden');
    expect(await names(page)).toEqual({ codex: 'Reviewer', chats: before.chats });
    await shot(page, info, '03-renamed-in-settings');
});

test('the command palette opens a visible agent chat by name and title', async ({ page }, info) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page, info);
    await page.getByRole('button', { name: 'Agents', exact: true }).first().click();
    await expect(page.getByRole('button', { name: 'New chat with Codex' })).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+K' : 'Control+K');
    const input = page.locator('[data-test="command-palette-input"]');
    await expect(input).toBeFocused();
    await input.fill('codex garden');
    const result = page.locator('[data-test="command-palette"]').getByRole('option').filter({ hasText: 'Plan the garden' });
    await expect(result).toHaveAttribute('aria-selected', 'true');
    await input.press('Enter');
    const chat = page.getByRole('tabpanel', { name: 'Plan the garden', exact: true });
    await expect(chat.getByText('What can I plant in April?', { exact: true })).toBeVisible({ timeout: 30_000 });
});

for (const theme of ['carbon', 'liquid-glass', 'material']) {
    test(`${theme} keeps agent settings steady on a phone`, async ({ page }, info) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.context().addCookies([{ name: 'or3_active_theme', value: theme, url: info.project.use.baseURL! }]);
        await page.addInitScript(name => localStorage.setItem('activeTheme', name), theme);
        await open(page, info);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await page.getByRole('button', { name: 'Agents', exact: true }).first().click();
        await page.getByRole('button', { name: 'Conversations with Codex' }).click();
        await page.locator('.history-open').filter({ hasText: 'Plan the garden' }).click();
        await expect(page.getByRole('button', { name: /^Codex model/ })).toBeVisible({ timeout: 15_000 });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByRole('button', { name: 'Agent settings', exact: true }).click();
        const settings = page.locator('.agent-settings');
        const effort = settings.locator('[data-agent-model] .effort');
        await expect(effort).toBeVisible();
        expect(await effort.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        const height = () => settings.evaluate(el => el.clientHeight);
        const initial = await height();
        for (const view of ['connection', 'devices']) {
            await settings.locator(`[data-${view}]`).click();
            await expect(settings).toHaveAttribute('data-view', view);
            await expect.poll(async () => Math.abs(await height() - initial)).toBeLessThan(2);
        }
        await page.setViewportSize({ width: 320, height: 510 });
        await expect(settings.locator('[data-link-device]')).toBeInViewport({ ratio: 1 });
        await expect(settings.locator('.devices__trust')).toBeInViewport({ ratio: 1 });
    });
}
