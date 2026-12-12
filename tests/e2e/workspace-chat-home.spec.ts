import { realpath } from 'node:fs/promises';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { registerAccount } from './fixtures/workspace-chat-home-account';

const configureButton = 'Customize start screen';
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message input', exact: true });

async function openFreshWorkspace(page: Page, info: TestInfo) {
    const origin = new URL(info.project.use.baseURL!).origin;
    await registerAccount(page.request, origin);
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await expect(composer(page)).toBeVisible({ timeout: 60_000 });
}

async function selectTheme(page: Page, theme: 'retro' | 'cyberpunk' | 'carbon') {
    await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
    await page.locator('#dashboard-sidebar, #dashboard-plugin-grid')
        .getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('dialog', { name: 'Settings', exact: true })
        .getByRole('button', { name: /^Appearance/ }).click();
    const appearance = page.getByRole('dialog', { name: 'Appearance', exact: true });
    await appearance.getByRole('tab', { name: 'Theme', exact: true }).click();
    await appearance.locator(`#dashboard-theme-btn-${theme}`).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await appearance.getByRole('button', { name: 'Close dashboard', exact: true }).click();
    await expect(appearance).toBeHidden();
}

/** Keep tools close to the block or its stack without obscuring content or other visible controls. */
async function expectToolsAtBlock(page: Page) {
    const tools = page.getByRole('toolbar', { name: 'Block tools' });
    await expect(tools).toBeVisible();
    await expect.poll(() => tools.evaluate(element => {
        const box = element.getBoundingClientRect();
        const editor = element.closest('.home-edit')!;
        const selected = editor.querySelector('.is-selected')!.closest('.workspace-chat-home-block')!;
        const block = selected.getBoundingClientRect();
        const stack = selected.closest('.workspace-chat-home-cell')!.getBoundingClientRect();
        const bar = editor.querySelector('.home-edit-bar')!.getBoundingClientRect();
        const gap = Math.min(Math.abs(block.top - box.bottom), Math.abs(box.top - block.bottom), Math.abs(stack.top - box.bottom));
        return [
            Math.abs(box.left + box.width / 2 - (block.left + block.width / 2)) > 2 && 'not centered',
            (gap < 6 || gap > 14) && 'not next to its block or stack',
            [...editor.querySelectorAll('.workspace-chat-home-block')].some(item => {
                const rect = item.getBoundingClientRect();
                return rect.left < box.right && rect.right > box.left && rect.top < box.bottom && rect.bottom > box.top;
            }) && 'covering a block',
            box.top < bar.bottom && 'under the edit bar',
            [...editor.querySelectorAll('.home-row-chrome:not(.is-covered)')].some(chrome => {
                const rect = chrome.getBoundingClientRect();
                return rect.left < box.right && rect.right > box.left && rect.top < box.bottom && rect.bottom > box.top;
            }) && 'over visible row controls',
            (box.left < 0 || box.right > window.innerWidth) && 'off screen',
        ].filter(Boolean);
    })).toEqual([]);
}

/** Selects every block in turn and checks where its toolbar lands. */
async function expectEveryToolbarAtBlock(page: Page, editor: Locator) {
    const blocks = editor.locator('.workspace-chat-home-block');
    for (let index = 0; index < await blocks.count(); index++) {
        await blocks.nth(index).locator('.home-block-handle').click();
        await expectToolsAtBlock(page);
    }
}

/** Drags like a person: the block toolbar must get out of the way before the drop. */
/** Where an element rests once scrolling and layout have finished moving it. */
async function restingBox(locator: Locator) {
    let last = '';
    await expect.poll(async () => last === (last = JSON.stringify(await locator.boundingBox()))).toBe(true);
    return JSON.parse(last) as NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>;
}

async function drag(page: Page, source: Locator, target: Locator) {
    const from = await restingBox(source);
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2 + 12, from.y + from.height / 2, { steps: 4 });
    await expect(page.getByRole('toolbar', { name: 'Block tools' })).toBeHidden();
    const to = await restingBox(target);
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
    await page.mouse.up();
}

async function screenshot(page: Page, info: TestInfo, name: string) {
    const path = info.outputPath(`${name}.png`);
    await page.screenshot({ path, animations: 'disabled', style: '[id^="nuxt-devtools"], nuxt-devtools-frame { display: none !important; }' });
    await info.attach(name, { path, contentType: 'image/png' });
}

test.describe('Workspace chat home', () => {
    test.skip(process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true', 'Use the disposable workspace cloud runner with --chat-home.');
    test.describe.configure({ timeout: 120_000 });
    test.use({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });

    test('an unpublished home keeps the theme default, disabled and custom states', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        const themeHome = page.locator('.chat-empty-state');
        await expect(themeHome.getByRole('button', { name: 'Start a chat', exact: true })).toBeVisible();
        await composer(page).focus();
        await expect(composer(page)).toBeFocused();
        await screenshot(page, info, '01-default-theme');

        await selectTheme(page, 'retro');
        await expect(themeHome).toHaveCount(0);
        await expect(composer(page)).toBeVisible();
        await screenshot(page, info, '02-disabled-theme');
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        await page.getByRole('button', { name: configureButton, exact: true }).press('Enter');
        await expect(editor.getByRole('button', { name: 'Add row', exact: true })).toBeVisible();
        await editor.getByRole('button', { name: 'Close editor' }).click();
        await expect(themeHome).toHaveCount(0);

        await selectTheme(page, 'cyberpunk');
        await expect(page.getByRole('heading', { name: 'Custom theme welcome' })).toBeVisible();
        await expect(composer(page)).toBeVisible();
        await screenshot(page, info, '03-custom-theme');
        await page.getByRole('button', { name: configureButton, exact: true }).press('Enter');
        // A theme's own start screen still opens as an editable standard layout.
        await expect(editor.getByRole('button', { name: 'Add row', exact: true })).toBeVisible();
        await editor.getByRole('button', { name: 'Close editor' }).click();
        await expect(page.getByRole('heading', { name: 'Custom theme welcome' })).toBeVisible();
    });

    test('desktop preview matches the theme and the published draft', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        const artwork = page.locator('img[src*="bird-on-cloud"]:visible');
        const backdrop = page.locator('.chat-empty-background:visible, .workspace-chat-home-backdrop-image:visible');
        const measure = async () => {
            await expect(artwork).toBeVisible();
            await expect(backdrop).toBeVisible();
            return {
                artwork: await artwork.boundingBox(),
                backdrop: await backdrop.evaluate(element => {
                    const { width, height, backgroundImage, backgroundSize, maskImage, opacity } = getComputedStyle(element);
                    return { width, height, backgroundImage, backgroundSize, maskImage, opacity };
                }),
            };
        };
        const theme = await measure();
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        await editor.getByRole('button', { name: 'Preview', exact: true }).click();
        expect(await measure()).toEqual(theme);

        await editor.getByRole('button', { name: 'Edit', exact: true }).click();
        await editor.getByRole('button', { name: 'Backdrop', exact: true }).click();
        await page.getByRole('dialog', { name: 'Backdrop', exact: true }).getByRole('slider').fill('0.65');
        await expect(editor.getByRole('button', { name: 'Publish', exact: true })).toBeEnabled();
        await editor.getByRole('button', { name: 'Preview', exact: true }).click();
        const draft = await measure();
        await screenshot(page, info, 'desktop-draft-preview');
        await editor.getByRole('button', { name: 'Publish', exact: true }).click();
        await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish to workspace' }).click();
        await expect(editor).toBeHidden();
        expect(await measure()).toEqual(draft);
        await screenshot(page, info, 'desktop-published');
    });

    test('an owner places widgets by keyboard and publishes the same reading order to narrow chats', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).press('Enter');
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        const announcements = editor.locator('[aria-live="polite"]');
        await editor.getByRole('button', { name: 'More layout options', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Clear layout', exact: true }).click();
        await screenshot(page, info, '04a-empty-editor');
        await editor.getByRole('button', { name: 'Add row', exact: true }).press('Enter');
        await editor.getByRole('button', { name: '2 columns', exact: true }).press('Enter');
        await expect(announcements).toHaveText('Added a 2-column row at position 1.');
        const addFirst = editor.getByRole('button', { name: 'Add widget to row 1, column group 1' });
        const addSecond = editor.getByRole('button', { name: 'Add widget to row 1, column group 2' });
        await expect(addFirst).toBeFocused();
        const picker = page.getByRole('dialog', { name: 'Add widget', exact: true });
        const search = picker.getByRole('textbox', { name: 'Search widgets' });
        await addFirst.press('Enter');
        await expect(search).toBeFocused();
        await screenshot(page, info, '04b-widget-picker');
        const top = (await search.boundingBox())!.y;
        await search.fill('weather');
        await expect(picker.getByText('No widgets found')).toBeVisible();
        expect(Math.abs((await search.boundingBox())!.y - top)).toBeLessThan(2);
        await picker.getByRole('button', { name: 'Clear search' }).click();
        await search.pressSequentially('Heading');
        await picker.getByRole('option', { name: /^Heading/ }).click();
        await expect(announcements).toHaveText('Added Welcome to row 1, column group 1.');
        const heading = 'Welcome to the workshop';
        await expect(editor.getByRole('textbox', { name: 'Heading', exact: true })).toBeFocused();
        await page.keyboard.type('Cancel this edit');
        await page.keyboard.press('Escape');
        await expect(editor.getByRole('button', { name: 'Welcome', exact: true })).toBeFocused();
        const field = editor.getByRole('textbox', { name: 'Heading', exact: true });
        await expect(field).toHaveText('Welcome');
        await field.focus();
        await page.keyboard.press('ControlOrMeta+a');
        await page.keyboard.type(heading);
        await expect(editor.getByRole('textbox', { name: 'Heading', exact: true })).toHaveText(heading);
        await editor.getByRole('textbox', { name: 'Heading', exact: true }).press('Enter');
        await screenshot(page, info, '04-owner-editor');
        await addSecond.press('Enter');
        await picker.getByRole('option', { name: /^Text/ }).click();
        await expect(announcements).toHaveText('Added empty text to row 1, column group 2.');
        const details = 'Bring your questions and draft ideas.';
        await editor.getByRole('textbox', { name: 'Text', exact: true }).fill(details);
        await editor.getByRole('textbox', { name: 'Text', exact: true }).blur();
        // Arrow keys on a block's grip move it; across columns it trades places.
        await editor.getByRole('button', { name: details, exact: true }).press('ArrowLeft');
        await expect(announcements).toHaveText(`Swapped ${details} with ${heading}.`);
        const movedTile = editor.getByRole('button', { name: details, exact: true });
        await expect(movedTile).toBeFocused();
        await movedTile.press('ControlOrMeta+z');
        await expect(announcements).toHaveText('Undid the last change.');
        await movedTile.press('ControlOrMeta+Shift+z');
        await expect(announcements).toHaveText('Redid the last change.');
        await movedTile.press('ControlOrMeta+z');
        await expect(announcements).toHaveText('Undid the last change.');

        await editor.getByRole('button', { name: 'Close editor', exact: true }).click();
        await expect(editor).toBeHidden();
        const { session: { workspace: { id: workspaceId } } } = await (await page.request.get('/api/auth/session')).json();
        const competingPublish = await page.request.post('/api/workspaces/home', {
            headers: { origin: new URL(page.url()).origin, 'x-or3-cloud-intent': 'mutation' },
            data: { workspaceId, revision: 0, layout: { version: 1, rows: [] } },
        });
        expect(competingPublish.ok(), await competingPublish.text()).toBe(true);
        await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
        await page.locator('#dashboard-sidebar, #dashboard-plugin-grid').getByRole('button', { name: 'Workspaces', exact: true }).click();
        await page.getByRole('button', { name: /^Chat start screen/ }).click();
        const settings = page.getByRole('dialog', { name: 'Chat start screen', exact: true });
        await settings.getByRole('button', { name: configureButton, exact: true }).click();
        await expect(editor.getByRole('button', { name: heading, exact: true })).toBeVisible();
        const staleDraft = editor.getByRole('alert').filter({ hasText: 'Another version was published.' });
        await expect(staleDraft).toBeVisible();
        await expect(editor.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled();
        await staleDraft.getByRole('button', { name: 'Keep my draft', exact: true }).click();
        await expect(staleDraft).toBeHidden();
        await editor.getByRole('button', { name: 'Preview', exact: true }).click();
        await expect(editor.getByRole('heading', { name: heading })).toBeVisible();
        await screenshot(page, info, '05-draft-preview');

        await editor.getByRole('button', { name: 'Publish', exact: true }).click();
        const confirmation = page.getByRole('dialog', { name: 'Publish start screen?' });
        await confirmation.getByRole('button', { name: 'Publish to workspace' }).click();
        await expect(page.getByText('Your start screen is live. Members see it on their next new chat.', { exact: true })).toBeVisible();
        const session = await (await page.request.get('/api/auth/session')).json();
        expect(session.workspaceHome.revision).toBe(2);
        await info.attach('published-layout.json', {
            contentType: 'application/json', body: JSON.stringify(session.workspaceHome.layout, null, 2),
        });

        await page.addInitScript(() => {
            const themeFlashes: string[] = [];
            Object.defineProperty(window, 'workspaceHomeThemeFlashes', { value: themeFlashes });
            const observer = new MutationObserver(() => {
                // The published home shares the theme's markup; only its artwork is theme-only here.
                const theme = document.querySelector<HTMLElement>('.chat-empty-hero');
                if (theme && theme.getClientRects().length) themeFlashes.push(theme.outerHTML);
            });
            observer.observe(document, { childList: true, subtree: true });
        });
        await page.goto('/chat');
        const home = page.getByRole('region', { name: 'Workspace start screen' });
        await expect(home.getByRole('heading', { name: heading })).toBeVisible();
        await expect(home.getByText(details, { exact: true })).toBeVisible();
        expect(await page.evaluate(() => Reflect.get(window, 'workspaceHomeThemeFlashes'))).toEqual([]);
        const input = composer(page);
        await input.focus();
        await expect(input).toBeFocused();
        await screenshot(page, info, '06-published-desktop');

        await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
        const previousTab = page.getByRole('tab', { name: 'New chat 1', exact: true });
        await previousTab.click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Open in split', exact: true }).click();
        await expect(home).toHaveCount(2);
        await expect(composer(page)).toHaveCount(2);
        await screenshot(page, info, '07-published-split-pane');

        await page.setViewportSize({ width: 320, height: 450 });
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const visibleHome = home.filter({ visible: true });
        const title = visibleHome.getByRole('heading', { name: heading });
        const paragraph = visibleHome.getByText(details, { exact: true });
        await expect(title).toBeVisible();
        await expect(paragraph).toBeVisible();
        await expect.poll(async () => {
            const titleBounds = await title.boundingBox();
            const detailsBounds = await paragraph.boundingBox();
            return !!titleBounds && !!detailsBounds && titleBounds.y + titleBounds.height <= detailsBounds.y;
        }).toBe(true);
        const phoneComposer = composer(page).filter({ visible: true });
        await phoneComposer.focus();
        await expect(phoneComposer).toBeFocused();
        await expect(phoneComposer).toBeInViewport();
        await screenshot(page, info, '08-published-phone');
    });

    test('an owner rearranges the start screen by dragging blocks', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        const bar = editor.getByRole('toolbar', { name: 'Start screen editing' });
        const barWidth = (await bar.boundingBox())!.width;
        await editor.getByRole('button', { name: 'Preview', exact: true }).click();
        expect((await bar.boundingBox())!.width).toBe(barWidth);
        await editor.getByRole('button', { name: 'Edit', exact: true }).click();

        const block = (inner: string) => editor.locator('.workspace-chat-home-block').filter({ has: page.locator(inner) });
        const card = (name: string) => block(`.chat-empty-action:has-text("${name}")`);
        const box = async (target: ReturnType<typeof block>) => (await target.boundingBox())!;
        // A card dragged from anywhere on it onto another card trades places with it.
        const order = async () => {
            const names = ['Start a chat', 'Start a project', 'Create a document'];
            const xs = await Promise.all(names.map(async name => (await box(card(name))).x));
            return names.map((name, i) => [xs[i]!, name] as const).sort((p, q) => p[0] - q[0]).map(([, name]) => name);
        };
        expect(await order()).toEqual(['Start a chat', 'Start a project', 'Create a document']);
        await drag(page, card('Create a document'), card('Start a chat'));
        await expect.poll(order).toEqual(['Create a document', 'Start a project', 'Start a chat']);

        // New text starts empty, and text being edited still takes a drop.
        await editor.getByRole('button', { name: 'Add row', exact: true }).click();
        await editor.getByRole('button', { name: '1 column', exact: true }).click();
        await editor.getByRole('button', { name: /^Add widget to row 3/ }).click();
        await page.getByRole('dialog', { name: 'Add widget', exact: true }).getByRole('option', { name: /^Text/ }).click();
        const text = editor.getByRole('textbox', { name: 'Text', exact: true });
        await expect(text).toHaveText('');
        await drag(page, card('Start a chat'), text);
        const copy = block('.workspace-chat-home-copy');
        await expect.poll(async () => (await box(card('Start a chat'))).y).toBeGreaterThan((await box(copy)).y);
        // Moved away and unselected, empty text still shows where it is.
        expect((await box(copy)).height).toBeGreaterThan(16);
        await screenshot(page, info, '09-dragged');
    });

    test('an owner styles a row and members see it', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        await editor.getByRole('button', { name: 'Style row 2', exact: true }).click();
        const settings = page.getByRole('dialog', { name: 'Style row 2', exact: true });
        await settings.getByRole('button', { name: 'Frosted', exact: true }).click();
        await settings.getByRole('button', { name: 'Roomy', exact: true }).click();
        await expect(settings.getByRole('button', { name: 'Frosted', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await screenshot(page, info, '10-row-style');
        await editor.getByRole('button', { name: 'Publish', exact: true }).click();
        await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish to workspace' }).click();
        await expect(editor).toBeHidden();
        const row = page.locator('.workspace-chat-home-row[data-surface="frosted"]');
        await expect(row).toHaveAttribute('data-spacing', 'roomy');
        const style = await row.evaluate(element => {
            const { backgroundColor, backdropFilter, columnGap } = getComputedStyle(element);
            return { backgroundColor, backdropFilter, columnGap };
        });
        expect(style.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
        expect(style.backdropFilter).toContain('blur');
        expect(style.columnGap).toBe('28px');
        await screenshot(page, info, '11-row-style-published');
    });

    test('command palette shortcuts run their command from the published start screen', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        await editor.getByRole('button', { name: 'Add row', exact: true }).click();
        await editor.getByRole('button', { name: '2 columns', exact: true }).click();
        const picker = page.getByRole('dialog', { name: 'Add widget', exact: true });
        await editor.getByRole('button', { name: 'Add widget to row 3, column group 1' }).click();
        for (const name of ['Start chat', 'New system prompt', 'System prompts', 'Dashboard', 'Image library', 'Theme settings', 'AI settings', 'Light or dark'])
            await expect(picker.getByRole('option', { name: new RegExp('^' + name) })).toBeVisible();
        await screenshot(page, info, '18-command-shortcuts');
        await picker.getByRole('option', { name: /^Light or dark/ }).click();
        await editor.getByRole('button', { name: 'Add widget to row 3, column group 2' }).click();
        await picker.getByRole('option', { name: /^Dashboard/ }).click();
        await editor.getByRole('button', { name: 'Publish', exact: true }).click();
        await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish to workspace' }).click();
        await expect(editor).toBeHidden();
        await screenshot(page, info, '19-command-shortcuts-published');

        const dark = () => page.evaluate(() => document.documentElement.classList.contains('dark'));
        const before = await dark();
        const home = page.locator('.workspace-chat-home');
        await home.getByRole('button', { name: 'Light or dark', exact: true }).click();
        await expect.poll(dark).toBe(!before);
        await home.getByRole('button', { name: 'Dashboard', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Close dashboard', exact: true })).toBeVisible();
    });

    test('a trusted plugin widget renders its own Vue component in the editor and on the published screen', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        // Registers through the real trusted host context, as a reviewed trusted-host package's setup() would.
        // The real path, so Vite gives the component and its scoped style one identity.
        const rejected = await page.evaluate(async fixture => {
            const { workspace } = (await (await fetch('/api/auth/session')).json()).session;
            const { createTrustedHostContext } = await import(/* @vite-ignore */ '/_nuxt/composables/plugins/trusted-host-context.ts');
            const { default: component } = await import(/* @vite-ignore */ `/_nuxt/@fs${fixture}`);
            const widget = {
                id: 'pulse', label: 'Team pulse', icon: 'lucide:activity', preferredColumns: 2 as const, component,
                settings: [{ id: 'goal', label: 'Daily goal', choices: [{ value: 'normal', label: '10 check-ins' }, { value: 'high', label: '20 check-ins' }] }],
            };
            const errors: string[] = [];
            const attempt = (register: () => unknown) => { try { register(); } catch (error) { errors.push((error as Error).message); } };
            const ungranted = createTrustedHostContext({ pluginId: 'or3.no-grant', version: '1.0.0', workspaceId: workspace.id, grants: [] });
            attempt(() => ungranted.context.ui.registerChatHomeWidget(widget));
            await ungranted.dispose();
            const host = createTrustedHostContext({ pluginId: 'or3.team-pulse', name: 'Team Pulse', version: '1.0.0', workspaceId: workspace.id, grants: ['ui.pane.register'] });
            attempt(() => host.context.ui.registerChatHomeWidget({ ...widget, component: undefined as never }));
            host.context.ui.registerChatHomeWidget(widget);
            window.addEventListener('team-pulse-dispose', () => { void host.dispose(); }, { once: true });
            return errors;
        }, await realpath('tests/e2e/fixtures/TrustedHomeWidget.vue'));
        expect(rejected).toHaveLength(2);

        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        await editor.getByRole('button', { name: 'Add row', exact: true }).click();
        await editor.getByRole('button', { name: '1 column', exact: true }).click();
        await editor.getByRole('button', { name: /^Add widget to row 3/ }).click();
        const picker = page.getByRole('dialog', { name: 'Add widget', exact: true });
        await expect(picker.getByText('Team Pulse', { exact: true })).toBeVisible();
        await picker.getByRole('option', { name: /^Team pulse/ }).click();
        const pulse = (scope: typeof page | typeof editor) => scope.getByRole('region', { name: 'Team pulse', exact: true });
        // The editor shows sample content, without live controls.
        await expect(pulse(editor).getByRole('heading', { name: 'Team pulse (sample)' })).toBeVisible();
        await expect(pulse(editor).getByRole('button', { name: 'Check in' })).toHaveCount(0);
        await page.getByRole('toolbar', { name: 'Block tools' }).getByRole('button', { name: 'Settings' }).click();
        await page.getByRole('dialog', { name: 'Settings', exact: true }).getByLabel('Daily goal').selectOption('high');
        await expect(pulse(editor)).toContainText('of 20 check-ins');
        await page.keyboard.press('Escape');
        await screenshot(page, info, '20-trusted-widget-editor');
        await editor.getByRole('button', { name: 'Publish', exact: true }).click();
        await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish to workspace' }).click();
        await expect(editor).toBeHidden();

        // Live, the component owns its state and interactions.
        const live = pulse(page);
        await expect(live.getByRole('heading', { name: 'Team pulse', exact: true })).toBeVisible();
        await expect(live).toContainText('3 of 20 check-ins');
        await live.getByRole('button', { name: 'Check in' }).click();
        await expect(live).toContainText('4 of 20 check-ins');
        expect(await live.evaluate(element => getComputedStyle(element).backgroundImage)).toContain('linear-gradient');
        await screenshot(page, info, '21-trusted-widget-published');

        // Disabling the plugin removes the widget; the owner can replace or remove the placement.
        await page.evaluate(() => window.dispatchEvent(new Event('team-pulse-dispose')));
        await expect(live).toHaveCount(0);
        await expect(page.getByText('This app is no longer available.')).toBeVisible();
    });

    test('an owner resizes a block by dragging its edge and moves it with the keyboard', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        const card = (name: string) => editor.locator('.workspace-chat-home-block').filter({ has: page.locator(`.chat-empty-action:has-text("${name}")`) });
        const box = async (name: string) => (await card(name).boundingBox())!;
        await card('Start a chat').locator('.home-block-hit').click();
        await expect(page.getByRole('toolbar', { name: 'Block tools' }).getByRole('button', { name: 'Icon' })).toBeVisible();

        await editor.locator('.home-block-handle').and(editor.getByRole('button', { name: 'Create a document', exact: true })).press('ArrowLeft');
        await expect.poll(async () => (await box('Create a document')).x < (await box('Start a project')).x).toBe(true);

        await card('Start a chat').locator('.home-block-hit').click();
        const one = await box('Start a chat');
        const width = editor.getByRole('slider', { name: 'Width of Start a chat' });
        await expect(width).toHaveAttribute('aria-valuenow', '1');
        const handle = (await width.boundingBox())!;
        await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
        await page.mouse.down();
        await page.mouse.move(handle.x + one.width, handle.y + handle.height / 2, { steps: 8 });
        await screenshot(page, info, '12-resizing');
        await page.mouse.up();
        await expect(width).toHaveAttribute('aria-valuenow', '2');
        expect((await box('Start a chat')).width).toBeGreaterThan(one.width * 1.8);
        await width.press('ArrowLeft');
        await expect(width).toHaveAttribute('aria-valuenow', '1');
        await expect.poll(async () => Math.round((await box('Start a chat')).width)).toBe(Math.round(one.width));
    });

    test('resizing previews real positions, text colors are recoverable and controls stay clear', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton });
        await editor.getByRole('button', { name: '4 columns in row 2' }).click();
        const cards = editor.locator('.workspace-chat-home-action');
        await cards.first().click({ force: true });
        const slider = editor.getByRole('slider', { name: 'Width of Start a chat' });
        const edge = await restingBox(slider);
        const before = await restingBox(cards.nth(1));
        await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
        await page.mouse.down();
        await page.mouse.move(edge.x + before.width + 20, edge.y + edge.height / 2, { steps: 12 });
        await expect(slider).toHaveAttribute('aria-valuenow', '2');
        const during = await restingBox(cards.nth(1));
        expect(during.x).toBeGreaterThan(before.x + before.width / 2);
        await screenshot(page, info, 'live-resize');
        await page.mouse.up();
        expect(Math.abs((await restingBox(cards.nth(1))).x - during.x)).toBeLessThan(2);
        await editor.getByRole('button', { name: 'Resize', exact: true }).click();
        await page.getByRole('button', { name: '1 column', exact: true }).click();
        await expect(slider).toHaveAttribute('aria-valuenow', '1');
        await page.keyboard.press('Escape');
        await editor.getByRole('button', { name: 'Add widget to row 1, column group 1' }).click();
        await page.getByRole('option', { name: /^Heading/ }).click();
        const field = editor.getByRole('textbox', { name: 'Heading' });
        await expect(field).toBeFocused();
        await page.keyboard.type('A bright start');
        await field.press('Enter');
        await editor.getByRole('button', { name: 'Color', exact: true }).click();
        await page.getByRole('button', { name: 'White', exact: true }).click();
        await expect(page.getByText(/Low contrast on light/)).toBeVisible();
        await screenshot(page, info, 'color-recovery');
        await page.getByRole('button', { name: 'Use automatic color' }).click();
        await expect(page.getByText(/Low contrast on light/)).toHaveCount(0);
        await page.keyboard.press('Escape');
        await editor.getByRole('button', { name: 'Duplicate', exact: true }).click();
        const tools = await restingBox(editor.getByRole('toolbar', { name: 'Block tools' }));
        const original = await restingBox(editor.getByRole('heading', { name: 'A bright start' }));
        expect(tools.y + tools.height <= original.y || tools.y >= original.y + original.height ||
            tools.x + tools.width <= original.x || tools.x >= original.x + original.width).toBe(true);
        await screenshot(page, info, 'duplicate-heading');

        // Clicking a projected edge must preserve the wider saved layout.
        await cards.first().click({ force: true });
        for (let i = 0; i < 3; i++) await slider.press('ArrowRight');
        await expect(slider).toHaveAttribute('aria-valuenow', '4');
        await page.setViewportSize({ width: 930, height: 830 });
        await expect.poll(() => cards.first().evaluate(el =>
            getComputedStyle(el.closest('.workspace-chat-home-row')!).gridTemplateColumns.split(' ').length)).toBeLessThan(4);
        await slider.click();
        await expect(slider).toHaveAttribute('aria-valuenow', '4');
        await slider.press('ArrowLeft');
        await expect(slider).toHaveAttribute('aria-valuenow', '3');
    });

    test('an owner edits blocks in place from a toolbar on the block', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        const tools = page.getByRole('toolbar', { name: 'Block tools' });
        const bar = editor.getByRole('toolbar', { name: 'Start screen editing' });
        const below = async (menu: Locator) => (await menu.boundingBox())!.y >= (await bar.boundingBox())!.y + (await bar.boundingBox())!.height;
        await expectEveryToolbarAtBlock(page, editor);

        // Shortcut text is typed on the card.
        const card = editor.locator('.workspace-chat-home-block').filter({ has: page.locator('.chat-empty-action:has-text("Start a chat")') });
        await card.locator('.home-block-hit').click();
        await expectToolsAtBlock(page);
        await screenshot(page, info, '14-shortcut-toolbar');
        const label = editor.getByRole('textbox', { name: 'Shortcut label', exact: true });
        await label.click();
        await page.keyboard.press('ControlOrMeta+a');
        await page.keyboard.type('Talk to OR3');
        await label.press('Enter');
        await expect(editor.locator('.chat-empty-action-label', { hasText: 'Talk to OR3' })).toBeVisible();
        await expect(editor.getByRole('textbox', { name: 'Shortcut description', exact: true })).toHaveText('Ask anything, explore ideas, or get help.');

        // Icons come from a searchable grid.
        await tools.getByRole('button', { name: 'Icon' }).click();
        const icons = page.getByRole('dialog', { name: 'Icon', exact: true });
        expect(await below(icons)).toBe(true);
        // The picker leaves the shortcut in view so hovered icons preview on it.
        const shortcut = (await editor.locator('.workspace-chat-home-block', { hasText: 'Talk to OR3' }).boundingBox())!;
        const picker = (await icons.boundingBox())!;
        expect(picker.y + picker.height <= shortcut.y || picker.y >= shortcut.y + shortcut.height).toBe(true);
        await icons.getByRole('textbox', { name: 'Search icons' }).fill('rock');
        await expect(icons.getByRole('button')).toHaveCount(1);
        await icons.getByRole('textbox', { name: 'Search icons' }).fill('');
        await screenshot(page, info, '15-icon-picker');
        await icons.getByRole('button', { name: 'rocket', exact: true }).click();
        await expect(icons.getByRole('button', { name: 'rocket', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await page.keyboard.press('Escape');
        await expect(icons).toBeHidden();
        await expectToolsAtBlock(page);
        await page.keyboard.press('Escape');
        await expect(tools).toBeHidden();

        // Row style and backdrop are small menus below the editing bar.
        await editor.getByRole('button', { name: 'Style row 2', exact: true }).click();
        const rowMenu = page.getByRole('dialog', { name: 'Style row 2', exact: true });
        await expect(rowMenu.getByRole('button', { name: 'Frosted', exact: true })).toBeVisible();
        expect(await below(rowMenu)).toBe(true);
        await screenshot(page, info, '16-row-menu');
        await page.keyboard.press('Escape');
        await editor.getByRole('button', { name: 'Backdrop', exact: true }).click();
        const backdropMenu = page.getByRole('dialog', { name: 'Backdrop', exact: true });
        await expect(backdropMenu.getByRole('slider')).toBeVisible();
        expect(await below(backdropMenu)).toBe(true);
        await screenshot(page, info, '17-backdrop-menu');
    });

    test.describe('in a narrow pane', () => {
        test.use({ viewport: { width: 1100, height: 800 } });

        test('a square theme keeps its corners and the full column layout', async ({ page }, info) => {
            await openFreshWorkspace(page, info);
            await selectTheme(page, 'carbon');
            await page.getByRole('button', { name: configureButton, exact: true }).click();
            const editor = page.getByRole('region', { name: configureButton, exact: true });
            const cards = editor.locator('.workspace-chat-home-block').filter({ has: page.locator('.chat-empty-action') });
            await expect(cards).toHaveCount(3);
            const tops = await cards.evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().top)));
            expect(new Set(tops).size).toBe(1);
            await expect(editor.locator('.home-edit-bar')).toHaveCSS('border-radius', '0px');
            await cards.first().locator('.home-block-hit').click();
            await expect(editor.locator('.home-block-handle').first()).toHaveCSS('border-radius', '0px');
            // Selecting keeps the columns where they are.
            expect(new Set(await cards.evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().top)))).size).toBe(1);
            await expectToolsAtBlock(page);
            await screenshot(page, info, '13-carbon-narrow');
            // Carbon stacks its heading and text in one cell: the closest fit there.
            await expectEveryToolbarAtBlock(page, editor);
            await editor.locator('.home-block-handle').nth(1).click();
            await screenshot(page, info, '13b-carbon-stacked-text');
        });
    });

    test.describe('on a phone', () => {
        test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

        test('an owner customizes and publishes the start screen on a phone', async ({ page }, info) => {
            await openFreshWorkspace(page, info);
            await screenshot(page, info, 'm01-phone-theme-home');
            await page.getByRole('button', { name: configureButton, exact: true }).click();
            const editor = page.getByRole('region', { name: configureButton, exact: true });
            await editor.getByRole('button', { name: 'More layout options', exact: true }).click();
            await page.getByRole('menuitem', { name: 'Clear layout', exact: true }).click();
            const recovery = editor.locator('.home-recovery');
            await expect(recovery).toContainText('Layout cleared');
            await expect.poll(async () => {
                const toast = await recovery.boundingBox();
                const composer = await page.locator('.chat-inner-input-container:visible').first().boundingBox();
                return !!toast && !!composer && toast.y + toast.height < composer.y;
            }).toBe(true);
            await screenshot(page, info, 'm02-phone-empty-editor');
            await recovery.getByRole('button', { name: 'Undo' }).click();
            await expect(editor.locator('.workspace-chat-home-action')).toHaveCount(3);
            await editor.getByRole('button', { name: 'More layout options', exact: true }).click();
            await page.getByRole('menuitem', { name: 'Clear layout', exact: true }).click();
            await editor.getByRole('button', { name: 'Add row', exact: true }).click();
            await screenshot(page, info, 'm03-phone-row-presets');
            await editor.getByRole('button', { name: '2 columns', exact: true }).click();
            await editor.getByRole('button', { name: 'Add widget to row 1, column group 1' }).click();
            const picker = page.getByRole('dialog', { name: 'Add widget', exact: true });
            await expect(picker.getByRole('option', { name: /^Heading/ })).toBeVisible();
            await screenshot(page, info, 'm04-phone-widget-picker');
            await picker.getByRole('option', { name: /^Heading/ }).click();
            await expect(picker).toBeHidden();
            await screenshot(page, info, 'm05-phone-heading-selected');
            await editor.getByRole('button', { name: 'Add widget to row 1, column group 2' }).click();
            await picker.getByRole('option', { name: /^Start chat/ }).click();
            await expect(picker).toBeHidden();
            await screenshot(page, info, 'm06-phone-shortcut-added');
            await editor.locator('.home-block-handle').and(editor.getByRole('button', { name: 'Start a chat', exact: true })).click();
            const settings = page.getByRole('dialog', { name: 'Selected block settings' });
            await expect(settings.getByRole('button', { name: 'Remove', exact: true })).toBeVisible();
            await screenshot(page, info, 'm06b-phone-block-sheet');
            await settings.getByText('Change icon', { exact: true }).click();
            await settings.getByRole('textbox', { name: 'Search icons' }).fill('rocket');
            await settings.getByRole('button', { name: 'rocket', exact: true }).click();
            await expect(settings.getByRole('button', { name: 'rocket', exact: true })).toHaveAttribute('aria-pressed', 'true');
            await settings.getByRole('button', { name: 'Close element controls', exact: true }).click();
            await expect(settings).toBeHidden();
            // Text that is not selected can still be edited in place.
            await editor.getByText('Welcome', { exact: true }).click({ force: true });
            const heading = editor.getByRole('textbox', { name: 'Heading', exact: true });
            await expect(heading).toBeFocused();
            await expect(page.getByRole('dialog', { name: 'Selected block settings' })).toHaveCount(0);
            await heading.fill('Hello team');
            await heading.press('Enter');
            await editor.getByRole('button', { name: 'Add row', exact: true }).click();
            await screenshot(page, info, 'm06c-phone-row-presets');
            await editor.getByRole('button', { name: '4 columns', exact: true }).click();
            await screenshot(page, info, 'm06d-phone-four-columns');
            await editor.getByRole('button', { name: 'Preview', exact: true }).click();
            await expect(page.getByRole('dialog', { name: 'Selected block settings' })).toHaveCount(0);
            await expect(editor.getByRole('button', { name: 'Publish', exact: true })).toBeInViewport({ ratio: 1 });
            await screenshot(page, info, 'm07-phone-preview');
            await editor.getByRole('button', { name: 'Publish', exact: true }).click();
            await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish to workspace' }).click();
            await expect(page.getByText('Your start screen is live. Members see it on their next new chat.', { exact: true })).toBeVisible();
            await page.goto('/chat');
            await expect(page.getByRole('region', { name: 'Workspace start screen' }).getByRole('heading', { name: 'Hello team' })).toBeVisible();
            await screenshot(page, info, 'm08-phone-published');
        });

        test('removing a theme shortcut keeps the others stacked on a phone', async ({ page }, info) => {
            await openFreshWorkspace(page, info);
            const home = page.getByRole('region', { name: 'Workspace start screen' });
            const cards = home.locator('.chat-empty-action');
            await expect(cards).toHaveCount(3);
            await page.getByRole('button', { name: configureButton, exact: true }).click();
            const editor = page.getByRole('region', { name: configureButton, exact: true });
            await editor.locator('.workspace-chat-home-block').filter({ hasText: 'Create a document' }).locator('.home-block-hit').click();
            const settings = page.getByRole('dialog', { name: 'Selected block settings' });
            await settings.getByRole('button', { name: 'Remove', exact: true }).click();
            await editor.getByRole('button', { name: 'Publish', exact: true }).click();
            await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish to workspace' }).click();
            await expect(editor).toBeHidden();
            await expect(cards).toHaveCount(2);
            const [first, second] = await Promise.all([cards.nth(0).boundingBox(), cards.nth(1).boundingBox()]);
            // Still the theme's full-width stack, not two squeezed columns.
            expect(Math.abs(first!.x - second!.x)).toBeLessThan(1);
            expect(Math.abs(first!.width - second!.width)).toBeLessThan(1);
            expect(second!.y).toBeGreaterThan(first!.y + first!.height);
            await screenshot(page, info, 'm09-phone-two-shortcuts');
        });

        test('touch drag preserves scroll and narrow shortcut layouts through publish', async ({ page }, info) => {
            await openFreshWorkspace(page, info);
            const customize = page.getByRole('button', { name: configureButton, exact: true });
            await customize.click();
            const editor = page.getByRole('region', { name: configureButton });
            const card = (label: string) => editor.locator('.workspace-chat-home-block').filter({ hasText: label });
            const client = await page.context().newCDPSession(page);
            const touch = async (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', box?: { x: number; y: number; width: number; height: number }) =>
                client.send('Input.dispatchTouchEvent', { type, touchPoints: box ? [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] : [] });
            const first = card('Start a chat');
            const second = card('Start a project');
            await page.setViewportSize({ width: 320, height: 720 });
            const bar = editor.getByRole('toolbar', { name: 'Start screen editing' });
            await expect.poll(() => bar.evaluate(node => [...node.querySelectorAll('button')].every(button => {
                const box = button.getBoundingClientRect();
                return box.left >= 0 && box.right <= innerWidth;
            }))).toBe(true);
            await screenshot(page, info, 'phone-compact-bar');
            await page.setViewportSize({ width: 390, height: 844 });
            await first.scrollIntoViewIfNeeded();
            await touch('touchStart', await restingBox(first));
            await expect(first.locator('.is-dragging')).toHaveCount(1);
            await touch('touchEnd');
            const quick = page.getByRole('dialog', { name: 'Selected block settings' });
            await expect(quick.getByRole('button', { name: 'Edit shortcut' })).toBeVisible();
            await screenshot(page, info, 'phone-quick-actions');
            await quick.getByRole('button', { name: 'Close element controls' }).click();
            await expect(quick).toBeHidden();
            await restingBox(first);
            await touch('touchStart', (await first.boundingBox())!);
            await expect(first.locator('.is-dragging')).toHaveCount(1);
            await touch('touchCancel');
            await expect(first.locator('.is-dragging')).toHaveCount(0);
            await touch('touchStart', (await first.boundingBox())!);
            await expect(first.locator('.is-dragging')).toHaveCount(1);
            await touch('touchMove', (await second.boundingBox())!);
            await expect(second.locator('.is-drop-target')).toHaveCount(1);
            await screenshot(page, info, 'touch-swap');
            await touch('touchEnd');
            await expect.poll(async () => (await first.boundingBox())!.y).toBeGreaterThan((await second.boundingBox())!.y);
            await expect(page.getByRole('dialog')).toHaveCount(0);
            await editor.getByRole('button', { name: '4 columns in row 2' }).click();
            await second.locator('.home-block-hit').tap();
            const settings = page.getByRole('dialog', { name: 'Selected block settings' });
            await expect(settings.getByText(/Width applies on larger screens/)).toBeVisible();
            // The dialog hides the canvas from the accessibility tree while it is open.
            await expect.poll(() => settings.evaluate(dialog => {
                const block = document.querySelector('.home-block-chrome.is-selected')!.getBoundingClientRect();
                const toolbar = document.querySelector('.home-edit-bar')!.getBoundingClientRect();
                return block.top >= toolbar.bottom && block.bottom <= dialog.getBoundingClientRect().top;
            })).toBe(true);
            await screenshot(page, info, 'phone-visible-selection');
            await settings.getByRole('button', { name: '2 columns', exact: true }).click();
            await settings.getByRole('textbox', { name: 'Label' }).fill('Start a project with the whole creative team');
            await settings.getByRole('button', { name: 'Close element controls' }).click();
            const stacked = async () => {
                const cards = page.locator('.workspace-chat-home-action:visible');
                await expect(cards).toHaveCount(3);
                await expect.poll(async () => cards.evaluateAll(nodes => nodes.every((node, i) =>
                    node.clientWidth > 210 && (!i || node.getBoundingClientRect().top >= nodes[i - 1]!.getBoundingClientRect().bottom)))).toBe(true);
            };
            await stacked();
            await editor.getByRole('button', { name: 'Preview', exact: true }).click();
            await stacked();
            await screenshot(page, info, 'phone-resized-preview');
            await editor.getByRole('button', { name: 'Publish', exact: true }).click();
            await page.getByRole('button', { name: 'Publish to workspace' }).click();
            await expect(editor).toBeHidden();
            for (const width of [320, 390, 430]) {
                await page.setViewportSize({ width, height: 844 });
                await stacked();
                await screenshot(page, info, 'phone-published-' + width);
            }
        });

        test('an owner reorders blocks with the move buttons on a phone', async ({ page }, info) => {
            await openFreshWorkspace(page, info);
            await page.getByRole('button', { name: configureButton, exact: true }).click();
            const editor = page.getByRole('region', { name: configureButton, exact: true });
            const card = (name: string) => editor.locator('.workspace-chat-home-block').filter({ has: page.locator(`.chat-empty-action:has-text("${name}")`) });
            await card('Start a chat').locator('.home-block-hit').click();
            const settings = page.getByRole('dialog', { name: 'Selected block settings' });
            await expect(settings.getByRole('button', { name: 'Move up', exact: true })).toBeVisible();
            await screenshot(page, info, 'm10-phone-move-buttons');
            await settings.getByRole('button', { name: 'Move down', exact: true }).click();
            await settings.getByRole('button', { name: 'Close element controls', exact: true }).click();
            // Both cards move as the sheet closes and the pane scrolls back.
            await expect.poll(() => editor.locator('.workspace-chat-home-action').evaluateAll(cards =>
                cards.map(card => card.querySelector('.chat-empty-action-label')?.textContent?.trim())))
                .toEqual(['Start a project', 'Start a chat', 'Create a document']);
            await expect.poll(async () => (await card('Start a chat').boundingBox())!.y -
                (await card('Start a project').boundingBox())!.y).toBeGreaterThan(0);
        });
    });
});
