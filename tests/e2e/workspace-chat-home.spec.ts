import { expect, test, type Page, type TestInfo } from '@playwright/test';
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
        await editor.getByRole('slider').fill('0.65');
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
        await search.pressSequentially('Heading');
        await picker.getByRole('option', { name: /^Heading/ }).click();
        await expect(announcements).toHaveText('Added Welcome to row 1, column group 1.');
        const heading = 'Welcome to the workshop';
        await editor.getByRole('textbox', { name: 'Heading', exact: true }).fill(heading);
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
        await card('Create a document').dragTo(card('Start a chat'));
        await expect.poll(order).toEqual(['Create a document', 'Start a project', 'Start a chat']);

        // New text starts empty, and text being edited still takes a drop.
        await editor.getByRole('button', { name: 'Add row', exact: true }).click();
        await editor.getByRole('button', { name: '1 column', exact: true }).click();
        await editor.getByRole('button', { name: /^Add widget to row 3/ }).click();
        await page.getByRole('dialog', { name: 'Add widget', exact: true }).getByRole('option', { name: /^Text/ }).click();
        const text = editor.getByRole('textbox', { name: 'Text', exact: true });
        await expect(text).toHaveText('');
        await card('Start a chat').dragTo(text);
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
        const settings = page.getByRole('complementary', { name: 'Row settings' });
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

    test('an owner resizes a block by dragging its edge and moves it with the keyboard', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        const card = (name: string) => editor.locator('.workspace-chat-home-block').filter({ has: page.locator(`.chat-empty-action:has-text("${name}")`) });
        const box = async (name: string) => (await card(name).boundingBox())!;
        await card('Start a chat').locator('.home-block-hit').click();
        const settings = page.getByRole('complementary', { name: 'Selected block settings' });
        await expect(settings.getByRole('heading', { name: 'Placement' })).toHaveCount(0);
        await expect(settings.getByRole('combobox')).toHaveCount(0);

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
            // The settings panel makes room, but shortcut cards stay side by side.
            await expect.poll(async () => new Set(await cards.evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().top)))).size).toBe(2);
            await screenshot(page, info, '13-carbon-narrow');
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
            await screenshot(page, info, 'm02-phone-empty-editor');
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
            // An unpublishable value is refused before autosave can store it.
            const icon = settings.getByPlaceholder('lucide:message-square');
            await icon.fill('my icon');
            await icon.press('Enter');
            await expect(page.getByText('Use an icon name like lucide:message-square.').first()).toBeVisible();
            await expect(icon).toHaveValue('');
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
            await expect(editor.getByRole('complementary')).toHaveCount(0);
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
            await expect.poll(async () => (await card('Start a chat').boundingBox())!.y)
                .toBeGreaterThan((await card('Start a project').boundingBox())!.y);
        });
    });
});
