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

async function openShortcutWorkspace(page: Page, info: TestInfo, label?: string, phoneSquares = false) {
    const origin = new URL(info.project.use.baseURL!).origin;
    await registerAccount(page.request, origin);
    const { session: { workspace: { id: workspaceId } } } = await (await page.request.get('/api/auth/session')).json();
    const blocks = ['open-image-library', 'open-system-prompts', 'open-dashboard', 'start-chat', 'create-document', 'start-project']
        .map((actionId, i) => ({ id: 'action-' + i, kind: 'action', actionId, label: i === 1 ? label : undefined }));
    const layout = {
        version: 1,
        rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks }] }],
        grid: blocks.map(({ id }, i) => ({ id, x: 0, y: 2 * i, w: 12, h: 2 })),
        compactColumns: 3,
        compactGrid: blocks.map(({ id }, i) => {
            if (!phoneSquares) return { id, x: 0, y: i, w: 12, h: 1 };
            const cell = [4, 0, 1, 3, 5, 2][i]!;
            return { id, x: (cell % 3) * 4, y: Math.floor(cell / 3), w: 4, h: 1 };
        }),
    };
    const response = await page.request.post('/api/workspaces/home', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' },
        data: { workspaceId, revision: 0, layout },
    });
    expect(response.ok(), await response.text()).toBe(true);
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.workspace-chat-home-action:visible')).toHaveCount(blocks.length, { timeout: 60_000 });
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

async function expectSingleRow(page: Page) {
    const bar = page.getByRole('toolbar', { name: 'Start screen editing' });
    await expect(bar).toBeInViewport({ ratio: 1 });
    await expect(bar.getByText('Publish', { exact: true })).toBeVisible();
    await expect.poll(() => bar.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        const buttons = [...element.querySelectorAll('button')].filter(button => button.offsetWidth);
        const boxes = buttons.map(button => button.getBoundingClientRect());
        return buttons[0]?.ariaLabel === 'Close editor' && buttons.at(-1)?.ariaLabel === 'Publish'
            && buttons.every(button => button.scrollWidth <= button.clientWidth + 1)
            && boxes.every((box, i) => Math.abs(box.top + box.height / 2 - bounds.top - bounds.height / 2) < 1
                && box.left >= bounds.left && box.right <= bounds.right
                && (!i || box.left >= boxes[i - 1]!.right - 0.5));
    })).toBe(true);
}

/** Keep tools close to the block or its stack without obscuring content or other visible controls. */
async function expectToolsAtBlock(page: Page) {
    const tools = page.getByRole('toolbar', { name: 'Block tools' });
    await expect(tools).toBeVisible();
    await expect.poll(() => tools.evaluate(element => {
        const box = element.getBoundingClientRect();
        const editor = element.closest('.home-edit')!;
        const tile = editor.querySelector('.home-grid-tile.selected')!.getBoundingClientRect();
        const bar = editor.querySelector('.home-edit-bar')!.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && box.top >= bar.bottom &&
            (box.bottom <= tile.top || box.top >= tile.bottom || box.right <= tile.left || box.left >= tile.right);
    })).toBe(true);
}

/** Selects every block in turn and checks where its toolbar lands. */
async function expectEveryToolbarAtBlock(page: Page, editor: Locator) {
    const blocks = editor.locator('.workspace-chat-home-block');
    for (let index = 0; index < await blocks.count(); index++) {
        await blocks.nth(index).locator('.tile-grip').click();
        await expectToolsAtBlock(page);
    }
}

/** Where an element rests once scrolling and layout have finished moving it. */
async function expectStackSpacing(container: Locator, count: number) {
    const buttons = container.locator('.home-grid-tile[data-stacked] .workspace-chat-home-action');
    await expect(buttons).toHaveCount(count);
    // Measure the visible buttons, since an extra grid track can be empty.
    await expect.poll(() => buttons.evaluateAll(nodes => {
        const grid = nodes[0]!.closest<HTMLElement>('.home-grid')!;
        const scale = grid.getBoundingClientRect().width / grid.offsetWidth;
        const boxes = nodes.map(node => node.getBoundingClientRect()).sort((a, b) => a.top - b.top);
        return boxes.slice(1).map((box, i) => Math.round((box.top - boxes[i]!.bottom) / scale));
    })).toEqual(Array(count - 1).fill(12));
}

async function restingBox(locator: Locator) {
    let last = '';
    await expect.poll(async () => last === (last = JSON.stringify(await locator.boundingBox()))).toBe(true);
    return JSON.parse(last) as NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>;
}

/** Drags like a person: the block toolbar must get out of the way before the drop. */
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

// Exercise the same layout constraints as desktops with non-overlay scrollbars.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

test.describe('Workspace chat home', () => {
    test.skip(process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true', 'Use the disposable workspace cloud runner with --chat-home.');
    test.describe.configure({ timeout: 120_000 });
    test.use({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });

    test('editing toolbar fits one row through desktop and narrow window resizes', async ({ page }, info) => {
        await page.addInitScript(() => localStorage.setItem('activeTheme', 'material'));
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const bar = page.getByRole('toolbar', { name: 'Start screen editing' });
        const button = (name: string) => bar.getByRole('button', { name, exact: true });
        await expect(button('Publish')).toBeDisabled();
        await page.getByRole('button', { name: 'Phone', exact: true }).click();
        await button('More layout options').click();
        await page.getByRole('menuitem', { name: 'Add widget', exact: true }).click();
        await page.getByRole('dialog', { name: 'Add widget', exact: true }).getByRole('button', { name: 'Heading', exact: true }).click();
        await expect(button('Publish')).toBeEnabled();
        const tools = page.getByRole('toolbar', { name: 'Block tools' });
        for (const width of [1440, 1024, 768, 712, 700, 540, 500, 460, 390, 360, 320, 280]) {
            await page.setViewportSize({ width, height: 860 });
            await expectSingleRow(page);
            await expect(tools).toBeInViewport({ ratio: 1 });
            if ([1440, 500, 320].includes(width)) await screenshot(page, info, 'toolbar-window-' + width);
        }
        await button('More layout options').click();
        await page.getByRole('menuitem', { name: 'Undo', exact: true }).click();
        await expect(button('Publish')).toBeDisabled();
        await button('More layout options').click();
        await page.getByRole('menuitem', { name: 'Redo', exact: true }).click();
        await expect(button('Publish')).toBeEnabled();
        await button('Preview').click();
        await expect(button('More layout options')).toBeHidden();
        await expect(button('Backdrop')).toBeHidden();
        await expectSingleRow(page);
        await page.setViewportSize({ width: 1280, height: 800 });
        await expectSingleRow(page);
        await expect(button('Backdrop')).toBeHidden();
        await screenshot(page, info, 'toolbar-preview');
        await button('Edit').click();
        await expect(button('Backdrop')).toBeVisible();
        await button('Close editor').click();
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        await expect(button('Publish')).toBeEnabled();
        await expect(page.getByText('Draft saved on this device', { exact: true })).toBeVisible();
    });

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
        await expect(editor.getByRole('button', { name: 'Add widget', exact: true })).toBeVisible();
        await editor.getByRole('button', { name: 'Close editor' }).click();
        await expect(themeHome).toHaveCount(0);

        await selectTheme(page, 'cyberpunk');
        await expect(page.getByRole('heading', { name: 'Custom theme welcome' })).toBeVisible();
        await expect(composer(page)).toBeVisible();
        await screenshot(page, info, '03-custom-theme');
        await page.getByRole('button', { name: configureButton, exact: true }).press('Enter');
        // A theme's own start screen still opens as an editable standard layout.
        await expect(editor.getByRole('button', { name: 'Add widget', exact: true })).toBeVisible();
        await editor.getByRole('button', { name: 'Close editor' }).click();
        await expect(page.getByRole('heading', { name: 'Custom theme welcome' })).toBeVisible();
    });

    test('Home settles at the shortcut stacking threshold', async ({ page }, info) => {
        await openShortcutWorkspace(page, info);
        const errors: string[] = [];
        page.on('pageerror', error => {
            if (error.message.includes('ResizeObserver loop')) errors.push(error.message);
        });
        await page.addStyleTag({ content: `
            .home-desktop-scroll { width: 450px !important; flex: 0 0 500px !important; scrollbar-width: auto !important; }
            .home-desktop-scroll::-webkit-scrollbar { width: 8px !important; }
        ` });
        const pane = page.locator('.home-desktop-scroll:visible').first();
        const widths = await pane.evaluate(async node => {
            const grid = node.querySelector('.home-grid')!;
            const samples = [];
            for (let i = 0; i < 20; i++) {
                await new Promise(requestAnimationFrame);
                samples.push(grid.getBoundingClientRect().width);
            }
            return samples.slice(-10);
        });
        expect(new Set(widths).size).toBe(1);
        expect(widths[0]).toBeGreaterThan(0);
        expect(errors).toEqual([]);
    });

    test('desktop split panes and preview reflow the same shortcuts without changing layouts', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
        await page.getByRole('tab', { name: 'New chat 1', exact: true }).click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Open in split', exact: true }).click();
        const panes = page.locator('.home-desktop-scroll:visible');
        await expect(panes).toHaveCount(2);
        const home = panes.first();
        const shortcut = home.locator('.workspace-chat-home-action').first();
        const original = await shortcut.elementHandle();
        const divider = page.getByRole('separator', { name: 'Resize pane 1' });
        const bounds = await restingBox(divider);
        const y = bounds.y + bounds.height * 0.25;
        await page.mouse.move(bounds.x + bounds.width / 2, y);
        await page.mouse.down();
        await page.mouse.move(bounds.x + 140, y, { steps: 10 });
        await expect(home.locator('[data-stacked]')).toHaveCount(0);
        await page.mouse.move(bounds.x - 175, y, { steps: 16 });
        await page.mouse.up();
        await expectStackSpacing(home, 3);
        await expect(home.locator('.home-grid.phone')).toHaveCount(0);
        expect(await original!.evaluate(node => node.isConnected)).toBe(true);
        const split = await restingBox(divider);
        await page.getByRole('button', { name: configureButton, exact: true }).first().click();
        const editor = page.getByRole('region', { name: configureButton });
        const button = (name: string) => editor.getByRole('button', { name, exact: true });
        await expect(button('Desktop')).toHaveAttribute('aria-pressed', 'true');
        await button('Preview').click();
        const grid = editor.locator('.home-grid');
        const first = await grid.locator('.workspace-chat-home-action').first().elementHandle();
        for (const [label, width] of [['Wide', 780], ['Split', 560], ['Narrow', 360]] as const) {
            await button(label).click();
            await expect.poll(() => grid.evaluate(el => el.clientWidth)).toBe(width);
            await expect(grid.locator('[data-stacked]')).toHaveCount(width < 414 ? 3 : 0);
            await expect(grid.locator('.chat-empty-action-description:visible')).toHaveCount(width < 672 ? 0 : 3);
        }
        await editor.getByRole('slider', { name: 'Preview width' }).fill('660');
        await expect.poll(() => grid.evaluate(el => el.clientWidth)).toBe(660);
        expect(await first!.evaluate(node => node.isConnected)).toBe(true);
        await button('Phone').click();
        await expect(grid).toHaveClass(/phone/);
        await button('Desktop').click();
        await expect(grid).not.toHaveClass(/phone/);
        await expect(button('Publish')).toBeDisabled();
        await button('Close editor').click();
        await expect(editor).toBeHidden();
        await expect(panes).toHaveCount(2);
        expect((await restingBox(divider)).x).toBeCloseTo(split.x, 0);
        expect(await original!.evaluate(node => node.isConnected)).toBe(true);
    });

    test('expanded editing keeps tools clear, follows a drag to the edge and accepts shortcuts from the canvas', async ({ page }, info) => {
        await page.setViewportSize({ width: 1100, height: 500 });
        await openShortcutWorkspace(page, info);
        await page.getByRole('button', { name: configureButton }).click();
        const studio = page.locator('.home-studio');
        const grip = studio.locator('.tile-grip').first();
        await grip.click();
        await expectToolsAtBlock(page);
        const tools = studio.getByRole('toolbar', { name: 'Block tools' });
        await expect.poll(() => tools.evaluate(element => {
            const bar = element.getBoundingClientRect();
            return [...document.querySelectorAll('.home-studio .home-grid-tile')].every(tile => {
                const rect = tile.getBoundingClientRect();
                return bar.bottom <= rect.top || bar.top >= rect.bottom || bar.left >= rect.right || bar.right <= rect.left;
            });
        })).toBe(true);
        const publish = studio.getByRole('button', { name: 'Publish', exact: true });
        // Selected shortcuts still drag from the card outside their inline text.
        const cards = studio.locator('.home-grid-tile');
        const first = cards.first();
        const second = cards.nth(1);
        await drag(page, first, second);
        await expect(publish).toBeEnabled();
        await studio.click({ position: { x: 8, y: 120 } });
        await page.keyboard.press('ControlOrMeta+z');
        await expect(publish).toBeDisabled();

        const box = await restingBox(grip);
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(440, 488, { steps: 12 });
        await expect.poll(() => studio.evaluate(el => el.scrollTop)).toBeGreaterThan(20);
        await page.keyboard.press('Escape');
        await page.mouse.up();
        await expect(studio).toBeVisible();
        await expect(publish).toBeDisabled();
        await grip.click();
        await expect(tools).toBeVisible();
        await studio.click({ position: { x: 8, y: 120 } });
        await page.keyboard.press('Escape');
        await expect(tools).toBeHidden();
        await expect(studio).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(studio).toBeHidden();
    });

    test('short desktop and simulated phone previews use the same card layout as the corresponding pane', async ({ page }, info) => {
        await page.setViewportSize({ width: 1512, height: 400 });
        await openShortcutWorkspace(page, info, 'Browse and manage all the saved system prompts for this workspace');
        const grid = page.locator('.home-grid:visible');
        const metrics = () => grid.evaluate(el => {
            const card = el.querySelector<HTMLElement>('.chat-empty-action')!;
            const { padding, gap } = getComputedStyle(card);
            const icon = card.querySelector<HTMLElement>('.chat-empty-action-icon')!;
            const description = card.querySelector<HTMLElement>('.chat-empty-action-description')!;
            return [el.clientWidth, card.clientHeight, padding, gap, icon.offsetWidth, description.offsetHeight];
        });
        await expect(grid.locator('.chat-empty-action-description:visible')).toHaveCount(6);
        const desktop = await metrics();
        await page.getByRole('button', { name: configureButton }).click();
        const studio = page.locator('.home-studio');
        await studio.getByRole('button', { name: 'Preview', exact: true }).click();
        await studio.getByRole('button', { name: 'Wide', exact: true }).click();
        await expect.poll(metrics).toEqual(desktop);
        await studio.getByRole('button', { name: 'Narrow', exact: true }).click();
        await expectStackSpacing(grid, 6);
        const heights = await grid.locator('.workspace-chat-home-action').evaluateAll(nodes => nodes.map(el => el.clientHeight));
        expect(heights[1]).toBeGreaterThan(heights[0]!);
        await studio.getByRole('button', { name: 'Phone', exact: true }).click();
        await expect(grid).toHaveClass(/simulated-phone/);
        await expect.poll(() => grid.evaluate(el => el.clientWidth)).toBe(370);
        const phone = await metrics();
        await studio.getByRole('button', { name: 'Close editor', exact: true }).click();
        await expect(studio).toBeHidden();
        await page.setViewportSize({ width: 382, height: 844 });
        await expect.poll(metrics).toEqual(phone);
    });

    test('desktop preview matches the theme and the published draft', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        const artwork = page.locator('img[src*="bird-on-cloud"]:visible');
        const backdrop = page.locator('.chat-empty-background:visible, .workspace-chat-home-backdrop-image:visible');
        const measure = async () => {
            await expect(artwork).toBeVisible();
            await expect(backdrop).toBeVisible();
            return {
                // Preview centers the artwork in the window. Live Home centers it in the pane.
                artwork: await artwork.evaluate(element => {
                    const { x, width, height } = element.getBoundingClientRect();
                    const home = element.closest('.workspace-chat-home')!.getBoundingClientRect();
                    return { width, height, centered: Math.abs(x + width / 2 - home.x - home.width / 2) < 1 };
                }),
                backdrop: await backdrop.evaluate(element => {
                    const { backgroundImage, backgroundSize, maskImage, opacity } = getComputedStyle(element);
                    return { backgroundImage, backgroundSize, maskImage, opacity };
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
        await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish' }).click();
        await expect(editor).toBeHidden();
        expect(await measure()).toEqual(draft);
        await screenshot(page, info, 'desktop-published');
    });

    test('an owner places widgets by keyboard and publishes the same reading order to narrow chats', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).press('Enter');
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        const announcements = editor.locator('[role="status"][aria-live="polite"]');
        await editor.getByRole('button', { name: 'More layout options', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Clear layout', exact: true }).click();
        await screenshot(page, info, '04a-empty-editor');
        const addFirst = editor.getByRole('button', { name: 'Add widget', exact: true });
        const addSecond = addFirst;

        const picker = page.getByRole('dialog', { name: 'Add widget', exact: true });
        const search = picker.getByRole('textbox', { name: 'Search widgets' });
        await addFirst.press('Enter');
        await expect(search).toBeFocused();
        await screenshot(page, info, '04b-widget-picker');
        const top = (await search.boundingBox())!.y;
        await search.fill('weather');
        await expect(picker.getByText('No saved widgets or shortcuts found')).toBeVisible();
        expect(Math.abs((await search.boundingBox())!.y - top)).toBeLessThan(2);
        await picker.getByRole('button', { name: 'Clear search' }).click();
        await search.pressSequentially('Heading');
        await picker.getByRole('button', { name: /^Heading/ }).click();
        await expect(announcements).toHaveText('Added Welcome.');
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
        await picker.getByRole('button', { name: /^Text/ }).click();
        await expect(announcements).toHaveText('Added text.');
        const details = 'Bring your questions and draft ideas.';
        await editor.getByRole('textbox', { name: 'Text', exact: true }).fill(details);
        await editor.getByRole('textbox', { name: 'Text', exact: true }).blur();
        // The row grip reorders a full-width band without changing its contents.
        await editor.getByRole('button', { name: 'Reorder row 2' }).press('ArrowUp');
        await expect(announcements).toHaveText('Updated the widget layout.');

        const movedTile = editor.getByRole('button', { name: details, exact: true });
        await movedTile.focus();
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
        await confirmation.getByRole('button', { name: 'Publish' }).click();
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

        await editor.getByRole('button', { name: 'Add widget', exact: true }).click();
        await page.getByRole('dialog', { name: 'Add widget', exact: true }).getByRole('button', { name: /^Text/ }).click();
        const text = editor.getByRole('textbox', { name: 'Text', exact: true });
        await expect(text).toHaveText('');
        await drag(page, card('Start a chat'), text);
        const copy = block('.workspace-chat-home-copy');
        await expect.poll(async () => (await box(card('Start a chat'))).y).toBeGreaterThan((await box(copy)).y);
        // Moved away and unselected, empty text still shows where it is.
        expect((await box(copy)).height).toBeGreaterThan(16);
        await screenshot(page, info, '09-dragged');
    });

    test('an owner styles a widget and members see it', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton, exact: true });
        await editor.locator('.tile-grip').first().click();
        await editor.getByRole('button', { name: 'Resize', exact: true }).click();
        await page.getByText('Appearance', { exact: true }).last().click();
        const settings = page.locator('details[open]').filter({ hasText: 'Appearance' });

        await settings.getByRole('button', { name: 'Frosted', exact: true }).click();
        await settings.getByRole('button', { name: 'Roomy', exact: true }).click();
        await expect(settings.getByRole('button', { name: 'Frosted', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await screenshot(page, info, '10-tile-style');
        await page.keyboard.press('Escape');
        await editor.getByRole('button', { name: 'Publish', exact: true }).click();
        await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish' }).click();
        await expect(editor).toBeHidden();
        const row = page.locator('.home-grid-tile[data-surface="frosted"]');
        await expect(row).toHaveAttribute('data-spacing', 'roomy');
        const style = await row.evaluate(element => {
            const { backgroundColor, backdropFilter } = getComputedStyle(element);
            return { backgroundColor, backdropFilter };
        });
        expect(style.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
        expect(style.backdropFilter).toContain('blur');
        await expect(row.locator('.tile-content')).toHaveCSS('padding-top', '16px');
        await screenshot(page, info, '11-row-style-published');
    });

    test('Home paints all six shortcuts together and handles an early click', async ({ page }, info) => {
        type TimedWindow = Window & { homeTiming: { first: number; all: number; count: number } };
        await page.addInitScript(() => {
            const seen = { first: 0, all: 0, count: 0 };
            Object.assign(window, { homeTiming: seen });
            function measure() {
                const actions = document.querySelectorAll('.workspace-chat-home [data-empty-chat-action]');
                const frame = Math.round(performance.now());
                if (!seen.first && actions.length) {
                    seen.first = frame;
                    seen.count = actions.length;
                }
                if (actions.length === 6) seen.all = frame;
                else requestAnimationFrame(measure);
            }
            requestAnimationFrame(measure);
        });
        await openShortcutWorkspace(page, info);
        for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt) await page.reload({ waitUntil: 'domcontentloaded' });
            await page.waitForFunction(() => (window as TimedWindow).homeTiming?.all);
            const timing = await page.evaluate(() => ({
                ...(window as TimedWindow).homeTiming,
                fcp: Math.round(performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0),
            }));
            console.log('Home timing', JSON.stringify(timing));
            expect(timing.count).toBe(6);
            expect(timing.all).toBe(timing.first);
        }
        await page.locator('[data-empty-chat-action="open-dashboard"]').click();
        await expect(page.getByRole('button', { name: 'Close dashboard', exact: true })).toBeVisible();
    });

    test('command palette shortcuts run their command from the published start screen', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton, exact: true });

        const picker = page.getByRole('dialog', { name: 'Add widget', exact: true });
        await editor.getByRole('button', { name: 'Add widget', exact: true }).click();
        for (const name of ['Start a chat', 'New system prompt', 'System prompts', 'Dashboard', 'Image library', 'Theme settings', 'AI settings', 'Light or dark'])
            await expect(picker.getByRole('button', { name: new RegExp('^' + name) })).toBeVisible();
        await screenshot(page, info, '18-command-shortcuts');
        await picker.getByRole('button', { name: /^Light or dark/ }).click();
        await editor.getByRole('button', { name: 'Add widget', exact: true }).click();
        await picker.getByRole('button', { name: /^Dashboard/ }).click();
        await editor.getByRole('button', { name: 'Publish', exact: true }).click();
        await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish' }).click();
        await expect(editor).toBeHidden();
        await screenshot(page, info, '19-command-shortcuts-published');

        const dark = () => page.evaluate(() => document.documentElement.classList.contains('dark'));
        const before = await dark();
        const home = page.locator('.workspace-chat-home');
        await home.getByRole('button', { name: 'Light or dark', exact: true }).click();
        await expect.poll(dark).toBe(!before);
        // The last shortcut must have room to paint its border and focus
        // ring even when the desktop grid lands between device pixels.
        const dashboard = home.getByRole('button', { name: 'Dashboard', exact: true });
        await dashboard.focus();
        await expect(dashboard).toBeFocused();
        await expect(dashboard).toHaveCSS('align-items', 'center');
        await expect(home.locator('.tile-scroll:has([data-empty-chat-action="open-dashboard"])')).toHaveCSS('overflow', 'visible');
        await dashboard.click();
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

        await editor.getByRole('button', { name: 'Add widget', exact: true }).click();
        const picker = page.getByRole('dialog', { name: 'Add widget', exact: true });
        await expect(picker.getByText('Team Pulse', { exact: true })).toBeVisible();
        await picker.getByRole('button', { name: /^Team pulse/ }).click();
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
        await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish' }).click();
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
        await card('Start a chat').locator('.tile-hit').click();
        await expect(page.getByRole('toolbar', { name: 'Block tools' }).getByRole('button', { name: 'Icon' })).toBeVisible();

        const grip = card('Create a document').locator('.tile-grip');
        const start = await box('Create a document');
        await grip.press('ArrowLeft');
        await expect.poll(async () => (await box('Create a document')).x).toBeLessThan(start.x);
        await editor.getByRole('button', { name: 'Undo layout change' }).click();

        await card('Start a chat').locator('.tile-hit').click();
        const one = await box('Start a chat');
        const width = card('Start a chat').locator('[data-edge="right"]');

        const handle = (await width.boundingBox())!;
        await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
        await page.mouse.down();
        await page.mouse.move(handle.x + one.width, handle.y + handle.height / 2, { steps: 8 });
        await screenshot(page, info, '12-resizing');
        await page.mouse.up();

        expect((await box('Start a chat')).width).toBeGreaterThan(one.width * 1.8);
        await editor.getByRole('button', { name: 'Undo layout change' }).click();

        await expect.poll(async () => Math.round((await box('Start a chat')).width)).toBe(Math.round(one.width));
    });

    test('resizing previews real positions, text colors are recoverable and controls stay clear', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).click();
        const editor = page.getByRole('region', { name: configureButton });
        const cards = editor.locator('.home-grid-tile[data-kind="action"]');
        await cards.first().locator('.tile-grip').click();
        const slider = cards.first().locator('[data-edge="right"]');

        const edge = await restingBox(slider);
        // Rows are sorted on drop. Compare the same shortcut across that reorder.
        const neighbor = cards.filter({ has: page.locator('[data-empty-chat-action="start-project"]') });
        const before = await restingBox(neighbor);
        await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
        await page.mouse.down();
        await page.mouse.move(edge.x + before.width + 20, edge.y + edge.height / 2, { steps: 12 });
        const during = await restingBox(neighbor);
        expect(Math.abs(during.x - before.x) + Math.abs(during.y - before.y)).toBeGreaterThan(1);

        await screenshot(page, info, 'live-resize');
        await page.mouse.up();
        expect(Math.abs((await restingBox(neighbor)).x - during.x)).toBeLessThan(2);
        await editor.getByRole('button', { name: 'Undo layout change' }).click();

        await editor.getByRole('button', { name: 'Add widget', exact: true }).click();
        await page.getByRole('button', { name: /^Heading/ }).click();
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

        // A change to the phone projection should leave desktop width intact.
        const savedWidth = (await restingBox(cards.first())).width;
        await editor.getByRole('button', { name: 'Phone', exact: true }).click();
        await expect(editor.locator('.home-grid.phone')).toBeVisible();
        await editor.locator('.home-grid-tile[data-kind="action"] .tile-grip').first().press('ArrowDown');
        await editor.getByRole('button', { name: 'Desktop', exact: true }).click();
        await expect(editor.locator('.home-grid.phone')).toHaveCount(0);
        await expect.poll(async () => Math.round((await restingBox(cards.first())).width)).toBe(Math.round(savedWidth));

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
        const card = editor.locator('.workspace-chat-home-block:has([data-empty-chat-action="start-chat"])');
        await card.locator('.tile-hit').click();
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
        await expect(icons.getByRole('group', { name: 'Icons' }).getByRole('button')).toHaveCount(1);
        await icons.getByRole('textbox', { name: 'Search icons' }).fill('');
        await screenshot(page, info, '15-icon-picker');
        await icons.getByRole('button', { name: 'rocket', exact: true }).click();
        await expect(icons.getByRole('button', { name: 'rocket', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await page.keyboard.press('Escape');
        await expect(icons).toBeHidden();
        await expectToolsAtBlock(page);
        await page.keyboard.press('Escape');
        await expect(tools).toBeHidden();

        // Appearance belongs to the selected tile.
        await card.locator('.tile-grip').click();
        await tools.getByRole('button', { name: 'Resize' }).click();
        await page.getByText('Appearance', { exact: true }).last().click();
        await expect(page.getByRole('button', { name: 'Frosted', exact: true })).toBeVisible();
        await screenshot(page, info, '16-tile-menu');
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
            await expectSingleRow(page);
            await cards.first().locator('.tile-hit').click();
            await expect(cards.first()).toHaveClass(/selected/);
            // Selecting keeps the columns where they are.
            expect(new Set(await cards.evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().top)))).size).toBe(1);
            await expectToolsAtBlock(page);
            await screenshot(page, info, '13-carbon-narrow');
            // Carbon stacks its heading and text in one cell: the closest fit there.
            await expectEveryToolbarAtBlock(page, editor);
            await editor.locator('.tile-grip').nth(1).click();
            await screenshot(page, info, '13b-carbon-stacked-text');
        });
    });

    test.describe('on a phone', () => {
        test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

        test('saved phone grid is visible before hydration and stays in place', async ({ page }, info) => {
            await page.addInitScript(() => localStorage.setItem('activeTheme', 'material'));
            await openShortcutWorkspace(page, info, undefined, true);
            // SSR reads the cookie, while the first visit applies localStorage
            // after mount. Reload only once both use the saved Material theme.
            await expect(page.locator('html')).toHaveAttribute('data-theme', 'material');
            await expect.poll(async () => (await page.context().cookies(page.url()))
                .find(cookie => cookie.name === 'or3_active_theme')?.value).toBe('material');
            const errors: string[] = [];
            page.on('console', message => {
                if (/hydration.*mismatch/i.test(message.text())) errors.push(message.text());
            });
            let release!: () => void;
            const paused = new Promise<void>(resolve => { release = resolve; });
            await page.route('**/_nuxt/**', async route => {
                if (route.request().resourceType() === 'script') await paused;
                await route.continue();
            });
            const actions = page.locator('.workspace-chat-home-action');
            const grid = () => actions.evaluateAll(nodes => nodes.map(el => {
                const { x, y, width, height } = el.getBoundingClientRect();
                return { label: (el as HTMLElement).innerText.trim(), x, y, width, height };
            }).sort((a, b) => a.y - b.y || a.x - b.x));
            await page.reload({ waitUntil: 'commit' });
            try {
                await expect(actions).toHaveCount(6);
                await expect(page.locator('.home-grid.phone')).toHaveCount(0);
                await expect(actions.first()).toBeVisible();
                await page.evaluate(() => document.fonts.ready);
                const first = await grid();
                expect(first[0]!.width).toBeGreaterThan(100);
                expect(first.map(a => a.label)).toEqual(['Prompts', 'Dashboard', 'New project', 'New chat', 'Images', 'New doc']);
                expect(new Set(first.map(a => a.y)).size).toBe(2);
                expect(new Set(first.map(a => a.x)).size).toBe(3);
                for (const a of first) expect(Math.abs(a.width - a.height)).toBeLessThan(1);
                release();
                await expect(page.locator('.home-grid.phone')).toBeVisible();
                await page.evaluate(() => new Promise<void>(resolve =>
                    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
                const after = await grid();
                for (const [i, a] of after.entries()) {
                    for (const key of ['x', 'y', 'width', 'height'] as const) {
                        expect(Math.abs(a[key] - first[i]![key]), a.label + ' ' + key).toBeLessThan(1);
                    }
                }
                expect(after.map(a => a.label)).toEqual(first.map(a => a.label));
                expect(errors).toEqual([]);
            } finally {
                release();
            }
        });

        test('docked editing toolbar fits one row on touch screens', async ({ page }, info) => {
            await page.addInitScript(() => localStorage.setItem('activeTheme', 'material'));
            await openFreshWorkspace(page, info);
            await page.getByRole('button', { name: configureButton, exact: true }).tap();
            const bar = page.getByRole('toolbar', { name: 'Start screen editing' });
            await expect(bar).toHaveClass(/docked/);
            for (const width of [430, 390, 360, 335, 320, 280]) {
                await page.setViewportSize({ width, height: 844 });
                await expectSingleRow(page);
                if ([390, 320].includes(width)) await screenshot(page, info, 'toolbar-phone-' + width);
                await bar.getByRole('button', { name: 'Preview', exact: true }).tap();
                await expectSingleRow(page);
                await expect(bar.getByRole('button', { name: 'More layout options' })).toBeHidden();
                await bar.getByRole('button', { name: 'Edit', exact: true }).tap();
            }
            await bar.getByRole('button', { name: 'More layout options' }).tap();
            await expect(page.getByRole('menuitem', { name: 'Undo', exact: true })).toBeVisible();
            await page.getByRole('menuitem', { name: 'Backdrop', exact: true }).tap();
            await expect(page.getByRole('dialog', { name: 'Backdrop settings' })).toBeVisible();
        });

        test('Material widget search and tiles follow the active palette', async ({ page }, info) => {
            await page.addInitScript(() => localStorage.setItem('activeTheme', 'material'));
            await openFreshWorkspace(page, info);
            await page.getByRole('button', { name: configureButton, exact: true }).click();
            await page.getByRole('button', { name: 'More layout options' }).click();
            await page.getByRole('menuitem', { name: 'Add widget', exact: true }).click();
            const picker = page.getByRole('dialog', { name: 'Add widget', exact: true });
            const search = picker.getByRole('textbox', { name: 'Search widgets' });
            const heading = picker.getByRole('button', { name: 'Heading', exact: true });
            const shortcut = picker.getByRole('button', { name: 'Start a chat', exact: true });
            await expect(search).toHaveCSS('border-top-width', '0px');
            await expect(search).toHaveCSS('height', '56px');
            // Change the roles in place to catch hard-coded fills, even if they match the default palette.
            await picker.evaluate(el => {
                el.style.setProperty('--md-sys-color-surface-container-high', '#123456');
                el.style.setProperty('--md-sys-color-secondary-container', '#234567');
                el.style.setProperty('--md-sys-color-surface-container-highest', '#345678');
                el.style.setProperty('--md-sys-shape-corner-medium', '17px');
            });
            await expect(search).toHaveCSS('background-color', 'rgb(18, 52, 86)');
            await expect(heading).toHaveCSS('background-color', 'rgb(35, 69, 103)');
            await expect(shortcut).toHaveCSS('background-color', 'rgb(52, 86, 120)');
            await expect(shortcut).toHaveCSS('border-radius', '17px');
            await search.fill('Heading');
            await expect(shortcut).toBeHidden();
            await picker.getByRole('button', { name: 'Clear search' }).click();
            await expect(search).toBeFocused();
            await expect(shortcut).toBeVisible();
        });

        test('an owner customizes and publishes the start screen on a phone', async ({ page }, info) => {
            await openFreshWorkspace(page, info);
            const canvas = page.locator('.home-mobile-scroll:visible').first();
            const input = page.locator('.chat-inner-input-container:visible').first();
            const mobileRow = page.locator('.workspace-chrome-mobile-row').first();
            const toolbar = page.getByRole('toolbar', { name: 'Start screen editing' });
            await expect(canvas).toBeVisible();
            // The mobile tab bar is hidden while editing. The composer
            // should move down by exactly the height the bar occupied.
            const nav = input.locator('.chat-mobile-nav');
            const composerTop = (await restingBox(input)).y + (await restingBox(nav)).height;
            await composer(page).focus();
            await expect(page.locator('.home-mobile-scroll').first()).toBeHidden();
            await composer(page).blur();
            await expect(canvas).toBeVisible();
            await screenshot(page, info, 'm01-phone-theme-home');
            await page.getByRole('button', { name: configureButton, exact: true }).click();
            const editor = page.getByRole('region', { name: configureButton, exact: true });
            await expect(mobileRow).toBeHidden();
            await expect(nav).toBeHidden();
            await expect(toolbar).toBeInViewport({ ratio: 1 });
            await expect.poll(async () => Math.abs((await input.boundingBox())!.y - composerTop)).toBeLessThan(2);
            await toolbar.getByRole('button', { name: 'More layout options', exact: true }).click();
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
            await toolbar.getByRole('button', { name: 'More layout options', exact: true }).click();
            await page.getByRole('menuitem', { name: 'Clear layout', exact: true }).click();

            await editor.getByRole('button', { name: 'Add widget', exact: true }).click();
            const picker = page.getByRole('dialog', { name: 'Add widget', exact: true });
            await expect(picker.locator('.chat-settings-sheet-handle')).toBeVisible();
            const search = picker.getByRole('textbox', { name: 'Search widgets' });
            const create = picker.getByRole('button', { name: 'Create widget', exact: true });
            await expect(search).not.toBeFocused();
            const searchTop = (await restingBox(search)).y;
            const createTop = (await restingBox(create)).y;
            const results = picker.locator('.home-gallery-results');
            await results.evaluate(el => { el.scrollTop = el.scrollHeight; });
            await expect(create).toBeInViewport({ ratio: 1 });
            expect((await restingBox(search)).y).toBeCloseTo(searchTop, 0);
            expect((await restingBox(create)).y).toBeCloseTo(createTop, 0);
            await results.evaluate(el => { el.scrollTop = 0; });
            await expect(picker.getByRole('button', { name: /^Heading/ })).toBeVisible();
            await screenshot(page, info, 'm04-phone-widget-picker');
            await picker.getByRole('button', { name: /^Heading/ }).click();
            await expect(picker).toBeHidden();
            await screenshot(page, info, 'm05-phone-heading-selected');
            await editor.getByRole('button', { name: 'Add widget', exact: true }).click();
            await picker.getByRole('button', { name: /^Start a chat/ }).click();
            await expect(picker).toBeHidden();
            await screenshot(page, info, 'm06-phone-shortcut-added');
            await editor.locator('.tile-grip').and(editor.getByRole('button', { name: 'Start a chat', exact: true })).click();
            const settings = page.getByRole('dialog', { name: 'Selected block settings' });
            await expect(settings.getByRole('button', { name: 'Remove', exact: true })).toBeVisible();
            await screenshot(page, info, 'm06b-phone-block-sheet');
            await settings.getByRole('button', { name: 'Edit shortcut' }).click();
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
            await editor.locator('.tile-grip').last().press('ArrowRight');
            await toolbar.getByRole('button', { name: 'Undo layout change' }).click();

            await toolbar.getByRole('button', { name: 'Preview', exact: true }).click();
            await expect(page.getByRole('dialog', { name: 'Selected block settings' })).toHaveCount(0);
            await expect(toolbar.getByRole('button', { name: 'Publish', exact: true })).toBeInViewport({ ratio: 1 });
            await screenshot(page, info, 'm07-phone-preview');
            await toolbar.getByRole('button', { name: 'Publish', exact: true }).click();
            await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish' }).click();
            await expect(page.getByText('Your start screen is live. Members see it on their next new chat.', { exact: true })).toBeVisible();
            await expect(mobileRow).toBeVisible();
            await page.goto('/chat');
            await expect(page.getByRole('region', { name: 'Workspace start screen' }).getByRole('heading', { name: 'Hello team' })).toBeVisible();
            await screenshot(page, info, 'm08-phone-published');
        });

        test('removing a theme shortcut keeps the other square shortcuts side by side', async ({ page }, info) => {
            await openFreshWorkspace(page, info);
            const home = page.getByRole('region', { name: 'Workspace start screen' });
            const cards = home.locator('.chat-empty-action');
            await expect(cards).toHaveCount(3);
            await page.getByRole('button', { name: configureButton, exact: true }).click();
            const editor = page.getByRole('region', { name: configureButton, exact: true });
            await editor.locator('.workspace-chat-home-block').filter({ has: page.locator('[data-empty-chat-action="create-document"]') }).locator('.tile-hit').click();
            const settings = page.getByRole('dialog', { name: 'Selected block settings' });
            await settings.getByRole('button', { name: 'Remove', exact: true }).click();
            await page.getByRole('toolbar', { name: 'Start screen editing' }).getByRole('button', { name: 'Publish', exact: true }).click();
            await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish' }).click();
            await expect(editor).toBeHidden();
            await expect(cards).toHaveCount(2);
            const [first, second] = await Promise.all([cards.nth(0).boundingBox(), cards.nth(1).boundingBox()]);
            expect(Math.abs(first!.y - second!.y)).toBeLessThan(1);
            expect(Math.abs(first!.width - first!.height)).toBeLessThan(1);
            expect(second!.x).toBeGreaterThan(first!.x + first!.width);
            await screenshot(page, info, 'm09-phone-two-shortcuts');
        });

        test('touch drag preserves scroll and narrow shortcut layouts through publish', async ({ page }, info) => {
            await openFreshWorkspace(page, info);
            const customize = page.getByRole('button', { name: configureButton, exact: true });
            await customize.click();
            const editor = page.getByRole('region', { name: configureButton });
            const card = (label: string) => editor.locator('.workspace-chat-home-block').filter({ has: page.locator('.chat-empty-action[aria-label="' + label + '"]') });
            const client = await page.context().newCDPSession(page);
            const touch = async (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', box?: { x: number; y: number; width: number; height: number }) =>
                client.send('Input.dispatchTouchEvent', { type, touchPoints: box ? [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] : [] });
            const first = card('Start a chat');
            const second = card('Start a project');
            await page.setViewportSize({ width: 320, height: 720 });
            const bar = page.getByRole('toolbar', { name: 'Start screen editing' });
            await expect.poll(() => bar.evaluate(node => [...node.querySelectorAll('button')].every(button => {
                const box = button.getBoundingClientRect();
                return box.left >= 0 && box.right <= innerWidth;
            }))).toBe(true);
            await screenshot(page, info, 'phone-compact-bar');
            await page.setViewportSize({ width: 390, height: 844 });
            await first.scrollIntoViewIfNeeded();
            await touch('touchStart', await restingBox(first));

            await touch('touchEnd');
            const quick = page.getByRole('dialog', { name: 'Selected block settings' });
            await expect(quick.getByRole('group', { name: 'Width' })).toBeVisible();
            await screenshot(page, info, 'phone-quick-actions');
            await quick.getByRole('button', { name: 'Close element controls' }).click();
            await expect(quick).toBeHidden();
            // A swipe on the canvas must not pan the whole layout. The held
            // drag below should still be able to swap tiles across columns.
            const canvas = page.locator('.home-mobile-scroll:visible').first();
            const add = editor.locator('.grid-add');
            await add.scrollIntoViewIfNeeded();
            const area = await restingBox(add);
            const startX = (await first.boundingBox())!.x;
            await touch('touchStart', { ...area, x: area.x + area.width / 4 });
            await touch('touchMove', { ...area, x: area.x - area.width / 4 });
            await touch('touchEnd');
            expect(await canvas.evaluate(node => ({
                x: node.scrollLeft,
                overflow: getComputedStyle(node).overflowX,
                bounce: getComputedStyle(node).overscrollBehaviorX,
            }))).toEqual({ x: 0, overflow: 'hidden', bounce: 'none' });
            expect((await first.boundingBox())!.x).toBeCloseTo(startX, 0);
            await first.scrollIntoViewIfNeeded();
            await restingBox(first);
            await touch('touchStart', (await first.boundingBox())!);
            await expect(first.locator('.tile-hint')).toHaveCount(1);
            await touch('touchCancel');
            await expect(first.locator('.tile-hint')).toHaveCount(0);
            await touch('touchStart', (await first.boundingBox())!);
            await expect(first.locator('.tile-hint')).toHaveCount(1);
            await touch('touchMove', (await second.boundingBox())!);
            await expect(first.locator('.tile-hint')).toBeVisible();
            await screenshot(page, info, 'touch-swap');
            await touch('touchEnd');
            await expect.poll(async () => (await first.boundingBox())!.x).toBeGreaterThan((await second.boundingBox())!.x);
            await expect(page.getByRole('dialog')).toHaveCount(0);

            await second.locator('.tile-hit').tap();
            const settings = page.getByRole('dialog', { name: 'Selected block settings' });

            // The dialog hides the canvas from the accessibility tree while it is open.
            await expect.poll(() => settings.evaluate(dialog => {
                const block = document.querySelector('.home-grid-tile.selected')!.getBoundingClientRect();
                const toolbar = document.querySelector('.home-edit-bar')!.getBoundingClientRect();
                return block.top >= toolbar.bottom && block.bottom <= dialog.getBoundingClientRect().top;
            })).toBe(true);
            await screenshot(page, info, 'phone-visible-selection');
            await expect(settings.getByRole('group', { name: 'Width' })).toBeVisible();
            await settings.getByRole('button', { name: 'Edit shortcut' }).click();
            await settings.getByRole('textbox', { name: 'Label' }).fill('Start a project with the whole creative team');
            await settings.getByRole('button', { name: 'Close element controls' }).click();
            const squares = async () => {
                const cards = page.locator('.workspace-chat-home-action:visible');
                await expect(cards).toHaveCount(3);
                await expect.poll(() => cards.evaluateAll(nodes => {
                    const boxes = nodes.map(node => node.getBoundingClientRect()).sort((a, b) => a.left - b.left);
                    return boxes.every((rect, i) => rect.width > 70 && Math.abs(rect.width - rect.height) < 1 &&
                        (!i || Math.abs(rect.top - boxes[0]!.top) < 1 && rect.left > boxes[i-1]!.right));
                })).toBe(true);

            };
            await squares();
            await bar.getByRole('button', { name: 'Preview', exact: true }).click();
            await squares();
            await screenshot(page, info, 'phone-resized-preview');
            await bar.getByRole('button', { name: 'Publish', exact: true }).click();
            await page.getByRole('dialog', { name: 'Publish start screen?' }).getByRole('button', { name: 'Publish', exact: true }).click();
            await expect(editor).toBeHidden();
            for (const width of [320, 390, 430]) {
                await page.setViewportSize({ width, height: 844 });
                await squares();
                await screenshot(page, info, 'phone-published-' + width);
            }
        });

        test('an owner reorders blocks with the move buttons on a phone', async ({ page }, info) => {
            await openFreshWorkspace(page, info);
            await page.getByRole('button', { name: configureButton, exact: true }).click();
            const editor = page.getByRole('region', { name: configureButton, exact: true });
            const card = (name: string) => editor.locator('.workspace-chat-home-block').filter({ has: page.locator(`.chat-empty-action[aria-label="${name}"]`) });
            await card('Start a chat').locator('.tile-hit').click();
            const settings = page.getByRole('dialog', { name: 'Selected block settings' });
            await settings.getByRole('button', { name: 'Layout and style' }).click();
            await expect(settings.getByRole('button', { name: 'Move later', exact: true })).toBeVisible();
            await screenshot(page, info, 'm10-phone-move-buttons');
            await settings.getByRole('button', { name: 'Move later', exact: true }).click();
            await settings.getByRole('button', { name: 'Close element controls', exact: true }).click();
            // Both cards move as the sheet closes and the pane scrolls back.

            await expect.poll(async () => (await card('Start a chat').boundingBox())!.x -
                (await card('Start a project').boundingBox())!.x).toBeGreaterThan(0);
        });
    });
});
