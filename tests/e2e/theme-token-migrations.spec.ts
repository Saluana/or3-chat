import { readFile, rm, writeFile } from 'node:fs/promises';
import { expect, test, webkit, type Locator, type Page, type TestInfo } from '@playwright/test';

type ThemeName = 'blank' | 'retro' | 'cyberpunk';
const draftPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const phoneKeyboardTest = test.extend({ hasTouch: true });
// WebKit's ephemeral contexts reject IndexedDB Blob writes. Exercise local
// attachment persistence with an isolated disk profile instead.
const phoneAttachmentTest = test.extend({
    page: async ({ browser, browserName, baseURL }, use, info) => {
        const options = { baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
        const profile = browserName === 'webkit' ? info.outputPath('browser-profile') : null;
        const context = profile
            ? await webkit.launchPersistentContext(profile, options)
            : await browser.newContext(options);
        try {
            await use(context.pages()[0] ?? await context.newPage());
        } finally {
            await context.close();
            if (profile) await rm(profile, { recursive: true, force: true });
        }
    },
});
const themes: ThemeName[] = ['blank', 'retro', 'cyberpunk'];
const chatThemes = [...themes, 'material', 'liquid-glass', 'carbon'] as const;

for (const theme of ['blank', 'liquid-glass'] as const) {
    test(`${theme} keeps a wrapped draft clear of controls and outlines Send on Tab`, async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await openResponsiveChat(page, theme, 'light');
        const input = page.getByRole('textbox', { name: 'Message input' });
        await input.fill('Keep this line clear of the settings and attachment buttons. '.repeat(4));
        const settings = page.getByRole('button', { name: 'Settings', exact: true });
        await expect(page.locator('.chat-input-main--multiline')).toBeVisible();
        await expect.poll(async () => {
            const text = await input.boundingBox();
            const button = await settings.boundingBox();
            return !!text && !!button && text.x >= button.x + button.width;
        }).toBe(true);

        await settings.focus();
        await page.keyboard.press('Tab');
        const send = page.getByRole('button', { name: 'Send message' });
        await expect(send).toBeFocused();
        await expect(send).toHaveCSS('outline-style', 'solid');
        await expect.poll(() => send.evaluate(el =>
            parseFloat(getComputedStyle(el).outlineOffset))).toBeGreaterThan(0);
    });
}

test('material keeps the composer flat and shows a ring for Tab navigation', async ({ page }) => {
    await openResponsiveChat(page, 'material', 'light');
    const composer = page.locator('.m3-chat-dropper');
    const editor = page.getByRole('textbox', { name: 'Message input' });
    const attach = page.getByRole('button', { name: 'Add attachments' });
    await editor.click();
    await expect(editor).toBeFocused();
    await expect(editor).toHaveCSS('caret-color', 'rgb(8, 117, 188)');
    await expect(composer).toHaveCSS('background-color', 'rgb(228, 237, 244)');
    await expect(composer).toHaveCSS('box-shadow', 'none');
    await expect(composer).toHaveCSS('outline-style', 'none');

    await attach.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(editor).toBeFocused();
    await expect(composer).toHaveCSS('outline-style', 'solid');
    await expect(composer).toHaveCSS('box-shadow', 'none');
    await page.keyboard.type('Draft');
    await expect(composer).toHaveCSS('outline-style', 'none');
    await expect(composer).toHaveCSS('box-shadow', 'none');
});

test('material elevates the secondary action and applies one Send hover layer', async ({ page }) => {
    await openResponsiveChat(page, 'material', 'light', false);
    const secondary = page.getByRole('button', { name: 'Use an existing API key' });
    await expect(secondary).toHaveCSS('background-color', 'rgb(241, 245, 249)');
    await expect(secondary).toHaveCSS('box-shadow', /0px 1px 3px 1px/);
    await expect(page.getByRole('button', { name: 'Dismiss welcome' })).toHaveCSS('box-shadow', 'none');
    await page.getByRole('button', { name: 'Dismiss welcome' }).click();
    await page.getByRole('textbox', { name: 'Message input' }).fill('Unsent draft');
    const send = page.getByRole('button', { name: 'Send message' });
    await send.hover();
    await expect.poll(() => send.evaluate(element =>
        getComputedStyle(element, '::after').backgroundColor)).toContain('0.08');
    await expect(send).toHaveCSS('background-color', 'rgb(8, 117, 188)');
});

test('light composer styling remains consistent across OS color preferences', async ({ page }) => {
    await openResponsiveChat(page, 'cyberpunk', 'light');
    await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
    await page.waitForTimeout(1000); // Let theme activation finish before comparing its styles.
    const composer = page.locator('.chat-composer-shell:visible').first();
    const styles = () => composer.evaluate(element => {
        const style = getComputedStyle(element);
        return { background: style.backgroundColor, border: style.borderColor, shadow: style.boxShadow };
    });
    await page.emulateMedia({ colorScheme: 'light' });
    const light = await styles();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(1000); // Let any theme-token transitions settle.
    expect(await styles()).toEqual(light);
    await expect(page.locator('html')).toHaveClass(/\blight\b/);
});

for (const theme of chatThemes) test(`UI audit: ${theme} phone model selection works through Settings without a toast`, async ({ page }, info) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.route(/\/models(?:\?|$)/, route => route.fulfill({ json: { data: [{
        id: 'openai/gpt-4o-mini', canonical_slug: 'openai/gpt-4o-mini', name: 'GPT-4o mini', context_length: 128000,
        created: 1, default_parameters: null, per_request_limits: null, supported_voices: null, endpoints: ['/api/v1/chat/completions'],
        links: { details: '/fixture/gpt-4o-mini' },
        top_provider: { context_length: 128000, max_completion_tokens: 8192, is_moderated: false },
        architecture: { modality: 'text->text', input_modalities: ['text'], output_modalities: ['text'] },
        supported_parameters: [], pricing: { prompt: '0', completion: '0' },
    }], links: { next: null }, total_count: 1 } }));
    await openResponsiveChat(page, theme, 'light', true, false);
    const settings = page.getByRole('button', { name: 'Settings', exact: true });
    await settings.click();
    await page.getByRole('button', { name: 'Current model', exact: true }).click();
    await page.getByRole('button', { name: 'Open full catalog', exact: true }).click();
    const catalog = page.getByRole('dialog', { name: 'Model catalog' });
    await expect(catalog).toBeVisible();
    await expect(catalog.getByRole('textbox', { name: 'Search models' })).toBeVisible();
    await expect(catalog.getByRole('button', { name: 'Sort models' })).toBeVisible();
    if (theme === 'blank') await captureChat(page, info, 'ui-audit-phone-catalog');
    await catalog.getByRole('button', { name: 'Details for GPT-4o mini', exact: true }).click();
    await page.getByRole('dialog', { name: 'Model details' }).getByRole('button', { name: 'Use model', exact: true }).click();
    await expect(catalog).not.toBeVisible();
    expect(await page.getByText('Model selected', { exact: true }).count()).toBe(0);
    await settings.click();
    await expect(page.getByRole('button', { name: 'Current model', exact: true })).toContainText('GPT-4o mini');
    await page.getByRole('button', { name: 'Close chat settings' }).click();
    if (theme === 'blank') await expect(page.getByText('Workspace chat', { exact: true })).not.toBeVisible();
    await captureChat(page, info, 'ui-audit-phone-model');
});

test.describe('mobile overlay touch targets', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    async function checkTarget(control: Locator, radius = 23) {
        await expect.poll(() => control.evaluate((element, offset) => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return [[-offset, 0], [offset, 0], [0, -offset], [0, offset]].every(([dx, dy]) =>
                element.contains(document.elementFromPoint(x + width / 2 + dx!, y + height / 2 + dy!)));
        }, radius)).toBe(true);
    }

    for (const theme of ['blank', 'material', 'liquid-glass', 'carbon'] as const) {
        test(`${theme} message buttons own both edges of their touch targets`, async ({ page }) => {
            await openResponsiveChat(page, theme, 'dark', false, true, '/__or3-chat-journey-test?workspace=1&turns=1');
            const input = page.getByRole('textbox', { name: 'Message input' });
            await input.fill('Check the message actions');
            await page.getByRole('button', { name: 'Send message' }).tap();
            const reply = page.getByText('Reply to Check the message actions', { exact: true });
            await expect(reply).toBeVisible();
            const rows = page.getByRole('group', { name: 'Message actions' });
            await expect(rows).toHaveCount(2);
            for (const row of await rows.all()) {
                await row.scrollIntoViewIfNeeded();
                await expect.poll(() => row.locator('.cm-action-group button').evaluateAll(buttons =>
                    buttons.length > 1 && buttons.every(button => {
                        const { left, right, top, height } = button.getBoundingClientRect();
                        return [left + 2, right - 2].every(x =>
                            button.contains(document.elementFromPoint(x, top + height / 2)));
                    }))).toBe(true);
            }
            // On a short landscape phone the old gap above the composer
            // left the controls on screen but pushed the reply above the header.
            await page.setViewportSize({ width: 568, height: 320 });
            await page.locator('.chat-message-list').evaluate(el => { el.scrollTop = el.scrollHeight; });
            await expect(reply).toBeInViewport({ ratio: 1 });
        });

        phoneAttachmentTest(`${theme} composer actions work on the first tap while typing`, async ({ page }) => {
            await openResponsiveChat(page, theme, 'light');
            const draft = 'Keep this draft while I check the model.';
            const input = page.getByRole('textbox', { name: 'Message input' });
            const nav = page.getByRole('navigation', { name: 'Chat navigation' });
            const settings = page.getByRole('button', { name: 'Settings', exact: true });
            const sheet = page.getByRole('dialog', { name: 'Chat settings' });
            await input.fill(draft);
            await expect(input).toBeFocused();
            await expect(nav).toBeHidden();
            await settings.tap();
            await expect(sheet).toBeVisible();
            await expect.poll(() => sheet.evaluate(el => el.contains(document.activeElement))).toBe(true);
            if (theme === 'carbon') {
                await checkTarget(sheet.getByRole('switch', { name: 'Use plugins and connectors in this chat' }), 17);
            }
            await sheet.getByRole('button', { name: 'Close chat settings' }).tap();
            await expect(settings).toBeFocused();
            await expect(nav).toBeVisible();

            await input.tap();
            await expect(nav).toBeHidden();
            const [chooser] = await Promise.all([
                page.waitForEvent('filechooser', { timeout: 5000 }),
                page.getByRole('button', { name: 'Add attachments' }).tap(),
            ]);
            await chooser.setFiles({
                name: 'draft.png', mimeType: 'image/png',
                buffer: draftPng,
            });
            const remove = page.getByRole('button', { name: 'Remove image' });
            await expect(remove).toBeVisible();
            await expect(page.getByRole('img', { name: 'Uploaded Image 1' })).toHaveJSProperty('naturalWidth', 1);
            await input.tap();
            await expect(nav).toBeHidden();
            await remove.tap();
            await expect(remove).toBeHidden();
            await expect(input).toHaveText(draft);
        });
    }

    test('carbon opens More actions even at the edge beside New chat', async ({ page }) => {
        await openResponsiveChat(page, 'carbon', 'light');
        for (const control of await page.locator('.workspace-chrome-mobile-row button:visible').all()) {
            await checkTarget(control, 21);
        }
        const more = page.getByRole('button', { name: 'More actions', exact: true });
        const bounds = (await more.boundingBox())!;
        await page.touchscreen.tap(Math.ceil(bounds.x) + 2, bounds.y + bounds.height / 2);
        const menu = page.getByRole('menu', { name: 'More actions' });
        await expect(menu.getByRole('menuitem', { name: '1 open tab' })).toBeVisible();
    });

    test('material keeps the dark composer flat on touch and uses the primary caret', async ({ page }) => {
        await openResponsiveChat(page, 'material', 'dark');
        const composer = page.locator('.m3-chat-dropper');
        const editor = page.getByRole('textbox', { name: 'Message input' });
        await editor.tap();
        await expect(editor).toBeFocused();
        await expect(composer).toHaveCSS('background-color', 'rgb(39, 42, 46)');
        await expect(composer).toHaveCSS('box-shadow', 'none');
        await expect(composer).toHaveCSS('outline-style', 'none');
        await expect.poll(() => editor.locator('p').first().evaluate(p =>
            getComputedStyle(p, '::after').backgroundColor)).toBe('rgb(156, 203, 255)');
        await editor.fill('Draft');
        await expect(editor).toHaveCSS('caret-color', 'rgb(156, 203, 255)');
    });

    test('material keeps keyboard focus visible inside phone shortcuts', async ({ page, browserName }) => {
        await openResponsiveChat(page, 'material', 'light');
        const shortcuts = page.locator('.home-grid.phone .workspace-chat-home-action');
        await shortcuts.first().focus();
        // macOS WebKit uses Option+Tab to include buttons in keyboard navigation.
        await page.keyboard.press(browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab');
        const project = shortcuts.nth(1);
        await expect(project).toBeFocused();
        await expect(project).toHaveCSS('outline-style', 'solid');
        // The phone tile scrolls right up to the button's edge.
        await expect.poll(() => project.evaluate(button => {
            const style = getComputedStyle(button);
            return parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
        })).toBeLessThanOrEqual(0);
    });

    test('material keeps compact shapes inside 48px touch targets', async ({ page }) => {
        await openResponsiveChat(page, 'material', 'light');
        const button = (name: string) => page.getByRole('button', { name, exact: true });
        for (const control of await page.locator('.workspace-chrome-mobile-row button:visible').all()) {
            await checkTarget(control);
        }
        for (const action of ['Add attachments', 'Settings', 'Send message']) {
            await checkTarget(button(action));
        }
        await expect(page.locator('.chat-empty-action').first()).toHaveCSS('border-radius', '12px');
        await button('Settings').tap();
        const sheet = page.getByRole('dialog', { name: 'Chat settings' });
        await expect(sheet).toHaveCSS('border-radius', '28px 28px 0px 0px');
        await expect(sheet.locator('.chat-settings-sheet-handle > span')).toHaveCSS('width', '32px');
        const toggle = sheet.getByRole('switch', { name: 'Use plugins and connectors in this chat' });
        await checkTarget(toggle);
        await expect(toggle).toHaveCSS('width', '52px');
        await expect(toggle).toHaveCSS('height', '32px');
        const thumb = toggle.locator('[data-slot="thumb"]');
        await expect(thumb).toHaveCSS('width', '24px');
        await toggle.hover();
        await page.mouse.down();
        try {
            await expect(thumb).toHaveCSS('width', '28px');
        } finally {
            await page.mouse.up();
        }
        await expect(thumb).toHaveCSS('width', '16px');
        await button('Current model').tap();
        const search = sheet.getByRole('textbox', { name: 'Search models' });
        await expect(search).toHaveCSS('height', '56px');
        await expect(search).toHaveCSS('font-size', '16px');
        const chip = button('All');
        await checkTarget(chip);
        await expect(chip).toHaveCSS('border-radius', '8px');
        await expect(chip).toHaveCSS('color', 'rgb(36, 79, 115)');
        await expect(chip).toHaveCSS('background-color', 'rgb(225, 239, 249)');
    });

    test('Chat Settings ignores off-page root pointer events but still dismisses normally', async ({ page }) => {
        await openResponsiveChat(page, 'blank', 'dark');
        const settings = page.getByRole('button', { name: 'Settings', exact: true });
        const sheet = page.getByRole('dialog', { name: 'Chat settings', exact: true });
        const current = sheet.getByRole('button', { name: 'Current model', exact: true });
        await settings.tap();
        // Wait for the portaled sheet and its outside listener to be mounted.
        await current.tap({ trial: true });
        await page.evaluate(async () => {
            const root = document.documentElement;
            const position = { bubbles: true, clientX: -1, clientY: -1, button: 0 };
            root.dispatchEvent(new PointerEvent('pointerdown', { ...position, pointerType: 'mouse' }));
            root.dispatchEvent(new MouseEvent('click', position));
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        });
        await current.tap({ timeout: 3000 });
        await expect(sheet.getByRole('button', { name: 'Back to chat settings' })).toBeVisible();
        await page.touchscreen.tap(12, 40);
        await expect(sheet).toBeHidden();

        await settings.tap();
        await expect(current).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(sheet).toBeHidden();

        await settings.tap();
        const handle = sheet.locator('.chat-settings-sheet-handle');
        await handle.click({ trial: true });
        const bounds = (await handle.boundingBox())!;
        const x = bounds.x + bounds.width / 2;
        const y = bounds.y + bounds.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x, y + 135, { steps: 10 });
        await page.mouse.up();
        await expect(sheet).toBeHidden();
    });

    test('opens the model picker and Files, then returns through Open tabs', async ({ page }) => {
        await openResponsiveChat(page, 'blank', 'dark');
        const settings = page.getByRole('button', { name: 'Settings', exact: true });
        await settings.tap();
        await page.getByRole('button', { name: 'Current model', exact: true }).tap();
        await expect(page.getByRole('button', { name: 'Back to chat settings' })).toBeVisible();
        await page.getByRole('button', { name: 'Back to chat settings' }).tap();
        await page.getByRole('button', { name: 'Close chat settings' }).tap();

        await page.getByRole('button', { name: 'Open sidebar', exact: true }).tap();
        await page.getByRole('button', { name: 'Projects', exact: true }).tap();
        await expect(page.getByText('No projects yet', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'More options', exact: true }).tap();
        await page.getByRole('button', { name: 'Files', exact: true }).tap();
        await expect(page.getByRole('region', { name: 'Workspace Files', exact: true })).toBeVisible();
        await expect(page.getByRole('dialog', { name: 'More', exact: true })).toBeHidden();
        await expect(page.getByText('No projects yet', { exact: true })).not.toBeInViewport();

        await page.getByRole('button', { name: /^Open tabs, current: Files/ }).tap();
        await page.getByRole('option', { name: /New chat/ }).tap();
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
        await expect(page.getByRole('region', { name: 'Workspace Files', exact: true })).toBeHidden();

        // With search input focused, the document result should preview on the
        // first touch, rather than dismissing search during keyboard blur.
        const openSearch = async () => {
            await page.getByRole('button', { name: 'Open sidebar', exact: true }).tap();
            await page.getByRole('button', { name: 'Search everything', exact: true }).tap();
            return page.getByRole('combobox', { name: /Search chats, documents/ });
        };
        const command = await openSearch();
        await command.fill('cmd: new document');
        await page.getByRole('option', { name: /New document Create a new document/ }).tap();
        const title = page.getByRole('textbox', { name: 'Document title', exact: true });
        await title.fill('Mobile overlay scratch');
        await title.press('Tab');
        await expect(page).toHaveURL(/\/docs\/.+/);
        const documentUrl = page.url();

        const query = await openSearch();
        await query.fill('doc: Mobile overlay scratch');
        await expect(query).toBeFocused();
        await page.getByRole('option', { name: /Mobile overlay scratch/ }).tap();
        const preview = page.getByRole('dialog', { name: 'Result preview', exact: true });
        await expect(preview.getByRole('heading', { name: 'Mobile overlay scratch' })).toBeVisible();
        await preview.getByRole('button', { name: 'Open', exact: true }).tap();
        await expect(preview).toBeHidden();
        await expect(page).toHaveURL(documentUrl);
        await expect(title).toHaveValue('Mobile overlay scratch');

    });
});

test('UI audit: blank tabs have distinct names and retain independent drafts after reload', async ({ page }, info) => {
    await openResponsiveChat(page, 'blank', 'light');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('First unsent draft');
    await page.locator('.workspace-tab-new').first().click();
    await input.fill('Second unsent draft');
    await expect(page.getByRole('tab', { name: 'New chat 1', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'New chat 2', exact: true })).toBeVisible();
    // Fractional overflow can hide the distinguishing digit without changing
    // the tab's accessible name or its integer scrollWidth.
    await expect.poll(() => page.locator('.workspace-tab-title').evaluateAll(titles =>
        titles.length === 2 && titles.every(title => {
            const range = document.createRange();
            range.selectNodeContents(title);
            return range.getBoundingClientRect().width <= title.getBoundingClientRect().width;
        }))).toBe(true);
    await page.getByRole('tab', { name: 'New chat 1', exact: true }).click();
    await expect(input).toHaveText('First unsent draft');
    await page.reload();
    await expect(input).toHaveText('First unsent draft');
    await page.getByRole('tab', { name: 'New chat 2', exact: true }).click();
    await expect(input).toHaveText('Second unsent draft');
    await captureChat(page, info, 'ui-audit-draft-tabs');
});

test('workspace history restores blank tabs and opens the documents route', async ({ page }) => {
    await openResponsiveChat(page, 'blank', 'light');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('First history draft');
    await page.locator('.workspace-tab-new').first().click();
    await input.fill('Second history draft');
    await page.getByTestId('sidebar-inner').getByRole('button', { name: 'Create a document', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Document title', exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/docs\/.+/);
    await page.goBack();
    await expect(input).toHaveText('Second history draft');
    await page.goBack();
    await expect(input).toHaveText('First history draft');
    await page.goForward();
    await expect(input).toHaveText('Second history draft');
    await page.goForward();
    await expect(page.getByRole('textbox', { name: 'Document title', exact: true })).toBeVisible();
    await page.evaluate(async () => {
        const root = document.querySelector('#__nuxt') as HTMLElement & { __vue_app__: { config: { globalProperties: { $router: { push(path: string): Promise<unknown> } } } } };
        await root.__vue_app__.config.globalProperties.$router.push('/docs');
    });
    await expect(page).toHaveURL(/\/docs$/);
    await expect(page.getByText('Select a document or create one from the sidebar.')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Document title', exact: true })).not.toBeVisible();
    await page.goBack();
    await expect(page.getByRole('textbox', { name: 'Document title', exact: true })).toBeVisible();
});

test('closing a split preserves a blank chat with a selected system prompt', async ({ page }) => {
    await openResponsiveChat(page, 'blank', 'light');
    await page.getByRole('button', { name: 'New split', exact: true }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).last().click();
    await page.getByRole('button', { name: 'System prompt for this chat', exact: true }).click();
    const disabled = page.getByRole('button', { name: /Disabled Send no system prompt/ });
    await disabled.click();
    await page.getByRole('button', { name: 'Switch to no system prompt', exact: true }).click();
    await expect(page.getByRole('button', { name: 'System prompt for this chat', exact: true })).toContainText('Disabled');
    await page.getByRole('button', { name: 'Close chat settings', exact: true }).click();
    await page.getByRole('button', { name: 'Close split', exact: true }).last().click();
    await expect(page.getByRole('tab', { name: 'New chat 2', exact: true })).toBeVisible();
    await page.reload();
    await page.getByRole('tab', { name: 'New chat 2', exact: true }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'System prompt for this chat', exact: true }).click();
    await expect(disabled).toHaveAttribute('aria-current', 'true');
});

test('the documents landing route is distinct and protected', async ({ page }) => {
    await openResponsiveChat(page, 'blank', 'light');
    const protectedRoute = await page.evaluate(async () => {
        const root = document.querySelector('#__nuxt') as HTMLElement & { __vue_app__: { config: { globalProperties: { $router: {
            push(path: string): Promise<unknown>; resolve(path: string): { meta: { lockPageProtected?: boolean } };
        } } } } };
        const router = root.__vue_app__.config.globalProperties.$router;
        await router.push('/docs');
        return router.resolve('/docs').meta.lockPageProtected;
    });
    expect(protectedRoute).toBe(true);
    await expect(page).toHaveURL(/\/docs$/);
    await expect(page.getByText('Select a document or create one from the sidebar.')).toBeVisible();
});

test('opening the documents landing route restores tabs without replacing the requested route', async ({ page }) => {
    await openResponsiveChat(page, 'blank', 'light');
    await page.getByRole('textbox', { name: 'Message input' }).fill('Draft before opening documents');
    await page.locator('.workspace-tab-new').first().click();
    await expect(page.getByRole('tab', { name: 'New chat 2', exact: true })).toBeVisible();
    await page.goto('/docs');
    await expect(page).toHaveURL(/\/docs$/);
    await expect(page.getByText('Select a document or create one from the sidebar.')).toBeVisible();
    await page.getByRole('tab', { name: 'New chat 2', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
    await page.getByRole('tab', { name: 'New chat 1', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Message input' })).toHaveText('Draft before opening documents');
});

test('UI audit: prompt title and instructions are named and remain saved after reopening', async ({ page }, info) => {
    await openResponsiveChat(page, 'blank', 'light');
    const openPrompts = async () => {
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('button', { name: 'System prompt for this chat', exact: true }).click();
        await page.getByRole('button', { name: 'Open full library', exact: true }).click();
    };
    await openPrompts();
    await page.getByRole('button', { name: 'Create prompt', exact: true }).click();
    await page.getByRole('textbox', { name: 'Prompt title', exact: true }).fill('Audit prompt', { timeout: 10_000 });
    const instructions = page.getByRole('textbox', { name: 'System prompt instructions', exact: true });
    await instructions.fill('Keep replies brief and specific.', { timeout: 10_000 });
    await page.getByRole('button', { name: 'Back to list', exact: true }).click();
    await page.getByRole('button', { name: 'Close system prompts', exact: true }).click();
    await page.reload();
    await page.getByRole('textbox', { name: 'Message input' }).waitFor();
    await openPrompts();
    await page.getByRole('article').filter({ has: page.getByRole('heading', { name: 'Audit prompt', exact: true }) }).click({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(instructions).toHaveText('Keep replies brief and specific.');
    await captureChat(page, info, 'ui-audit-prompt-editor');
});
type ColorMode = 'light' | 'dark';

const modes: ColorMode[] = ['light', 'dark'];
const viewports = [
    { name: 'desktop', width: 1280, height: 900, mobile: false },
    { name: 'mobile', width: 390, height: 844, mobile: true },
] as const;

const chatViewports = [
    { width: 320, height: 568 },
    { width: 360, height: 640 },
    { width: 390, height: 844 },
    { width: 430, height: 932 },
    { width: 640, height: 480 },
    { width: 767, height: 1024 },
    { width: 768, height: 1024 },
    { width: 820, height: 1180 },
    { width: 1024, height: 768 },
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
    { width: 2560, height: 1440 },
    { width: 844, height: 390 },
    // Reduced available height while a phone keyboard is visible.
    { width: 390, height: 320 },
];

async function openResponsiveChat(
    page: Page,
    theme: (typeof chatThemes)[number],
    mode: ColorMode,
    dismissWelcome = true,
    mockCatalog = true,
    path = '/chat',
): Promise<void> {
    // The journey harness uses a synthetic base with no real models endpoint.
    // Tests exercising catalog contents install their own route instead.
    if (mockCatalog) await page.route('**/api/__or3-e2e/models*', route => route.fulfill({
        json: { data: [], links: { next: null }, total_count: 0 },
    }));
    // Layout checks must never invoke an instance's configured AI provider.
    await page.route(/(?:openrouter\.ai\/|\/api\/openrouter\/)/, async (route) => {
        if (route.request().method() === 'POST') await route.abort('blockedbyclient');
        else await route.fallback();
    });
    await page.context().addCookies([
        { name: 'or3_active_theme', value: theme, domain: '127.0.0.1', path: '/' },
        {
            name: 'or3_workspace_profile_v1',
            value: encodeURIComponent(JSON.stringify({
                version: 1, workspaceId: 'local', profileId: 'standard-or3',
            })),
            domain: '127.0.0.1', path: '/',
        },
    ]);
    await page.addInitScript(({ theme, mode }) => {
        localStorage.setItem('activeTheme', theme);
        localStorage.setItem('theme', mode);
    }, { theme, mode });
    await page.goto(path);
    await expect(page.getByRole('textbox', { name: 'Message input' }).first())
        .toBeVisible({ timeout: 30_000 });
    if (dismissWelcome) {
        // A fresh profile always gets the first-run card, after an async storage
        // read. Wait for it so it cannot open over later layout checks.
        await page.getByRole('button', { name: 'Dismiss welcome' }).click();
        await expect(page.locator('[data-welcome-backdrop]')).toHaveCount(0);
    }
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

async function expectComposerFits(page: Page): Promise<void> {
    await expect.poll(() => page.locator('.chat-input-main:visible').evaluateAll((elements) =>
        elements.every((element) => {
            const pane = element.closest('.chat-container-root');
            if (!pane) return false;
            const bounds = element.getBoundingClientRect();
            const paneBounds = pane.getBoundingClientRect();
            return bounds.left >= paneBounds.left - 1 &&
                bounds.right <= paneBounds.right + 1 &&
                bounds.top >= paneBounds.top && bounds.bottom <= innerHeight + 1 &&
                bounds.height < innerHeight * 0.65;
        })
    )).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth))
        .toBeLessThanOrEqual(page.viewportSize()!.width);
    for (const button of await page.locator('.chat-input-main:visible')
        .getByRole('button', { name: /^(Add attachments|Settings|Send message)$/ }).all()) {
        await expect(button).toBeInViewport({ ratio: 1 });
        await expect.poll(() => button.evaluate((element) => {
            const bounds = element.getBoundingClientRect();
            return element.contains(document.elementFromPoint(
                bounds.left + bounds.width / 2, bounds.top + bounds.height / 2
            ));
        })).toBe(true);
    }
}

async function captureChat(page: Page, info: TestInfo, name: string): Promise<void> {
    const path = info.outputPath(`${name}.png`);
    await page.screenshot({ path, animations: 'disabled', scale: 'css' });
    await info.attach(name, { path, contentType: 'image/png' });
    // Playwright copies path attachments; keep the report copy only.
    await rm(path);
    if (name.includes('keyboard')) {
        const frame = await page.evaluate(() => ({
            layout: { width: innerWidth, height: innerHeight },
            visible: { width: visualViewport!.width, height: visualViewport!.height, top: visualViewport!.offsetTop },
        }));
        const metadataPath = info.outputPath(`${name}-viewport.json`);
        await writeFile(metadataPath, JSON.stringify(frame));
        await info.attach(`${name}-viewport`, { path: metadataPath, contentType: 'application/json' });
        await rm(metadataPath);
    }
}

// Dialogs are exercised through the same controls users open them with. These
// cases guard clipping, unusable touch actions, and lost focus across resizes.
async function expectDialogFits(page: Page, name: string): Promise<void> {
    const dialog = page.getByRole('dialog', { name, exact: true });
    await expect(dialog).toBeVisible();
    await expect.poll(() => dialog.evaluate((element) => {
        const r = element.getBoundingClientRect();
        return r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 &&
            r.bottom <= innerHeight + 1 && element.scrollWidth <= element.clientWidth + 1;
    })).toBe(true);
    for (const button of await dialog.locator('[data-slot="header"] button:visible, #dashboard-page-header button:visible, [data-slot="footer"] button:visible').all()) {
        await expect(button).toBeInViewport({ ratio: 1 });
        if (page.viewportSize()!.width < 768) {
            // The dialog's entrance transform briefly scales its 44px controls.
            await expect.poll(async () => (await button.boundingBox())?.height ?? 0)
                .toBeGreaterThanOrEqual(44);
        }
    }
}

async function expectDialogFocusLoop(page: Page, name: string): Promise<void> {
    const dialog = page.getByRole('dialog', { name, exact: true });
    for (let i = 0; i < 16; i++) {
        await page.keyboard.press(i < 12 ? 'Tab' : 'Shift+Tab');
        await expect.poll(() => dialog.evaluate((element) => {
            const focused = document.activeElement;
            if (!focused || !element.contains(focused)) return false;
            const r = focused.getBoundingClientRect();
            return r.top >= -1 && r.bottom <= innerHeight + 1 &&
                r.left >= -1 && r.right <= innerWidth + 1;
        })).toBe(true);
    }
}

async function expectSearchChoicesVisible(page: Page): Promise<void> {
    const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
    const second = palette.getByRole('option').nth(1);
    await expect(second).toBeVisible();
    await expect.poll(() => second.evaluate(element => {
        const results = element.closest('.or3-palette-results')!;
        const r = element.getBoundingClientRect();
        const viewport = results.getBoundingClientRect();
        return r.top >= viewport.top - 1 && r.bottom <= viewport.bottom + 1;
    })).toBe(true);
}

async function runPaletteCommand(page: Page, label: string): Promise<void> {
    await page.keyboard.press('ControlOrMeta+k');
    const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
    await palette.getByRole('combobox').fill(label);
    await palette.getByRole('option', { name: new RegExp(`^${label} `) }).first().click();
    // Mobile command rows run on the first tap. Desktop's first click only
    // locks the preview, so its primary action still needs activation.
    if (page.viewportSize()!.width >= 640) {
        await palette.getByRole('group', { name: 'Result actions', exact: true })
            .getByRole('button', { name: label, exact: true }).click();
    }
    await expect(palette).toBeHidden();
}

async function expectDashboardGuttersAligned(page: Page): Promise<void> {
    const dialog = page.getByRole('dialog', { name: 'Appearance', exact: true });
    await expect.poll(() => dialog.evaluate(element => {
        const title = element.querySelector<HTMLElement>('.dashboard-shell-title')!;
        const titleLeft = title.getBoundingClientRect().left;
        const zoom = Number.parseFloat(getComputedStyle(document.body).zoom) || 1;
        return ['#dashboard-page-header', '.dashboard-page-frame'].every(selector => {
            const target = element.querySelector<HTMLElement>(selector)!;
            const contentLeft = target.getBoundingClientRect().left +
                Number.parseFloat(getComputedStyle(target).paddingLeft) * zoom;
            return Math.abs(contentLeft - titleLeft) <= 1;
        });
    })).toBe(true);
}

test.describe('searchable selector focus', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('phone taps browse before focusing search, but keyboard and desktop still autofocus', async ({ page }) => {
        await openResponsiveChat(page, 'blank', 'dark');
        await page.getByRole('button', { name: 'Settings', exact: true }).tap();
        await page.getByRole('button', { name: 'Current model', exact: true }).tap();
        await page.getByRole('button', { name: 'Open full catalog', exact: true }).tap();
        const catalog = page.getByRole('dialog', { name: 'Model catalog', exact: true });
        const sort = catalog.getByRole('button', { name: 'Sort models', exact: true });
        const search = page.getByPlaceholder('Search…', { exact: true });
        await sort.evaluate(element => {
            document.addEventListener('focusin', event => {
                if (event.target instanceof HTMLInputElement && event.target.matches('input[role="combobox"]')) {
                    element.dataset.searchFocused = 'true';
                }
            });
        });

        await sort.tap();
        await expect(search).toBeVisible();
        await expect(search).not.toBeFocused();
        await expect(sort).not.toHaveAttribute('data-search-focused', 'true');
        await search.tap();
        await expect(search).toBeFocused();
        await search.fill('name');
        await page.getByRole('option', { name: /Name A–Z/ }).tap();
        await expect(sort).toHaveAttribute('aria-expanded', 'false');
        await expect(search).toBeHidden();

        await sort.press('Enter');
        await expect(search).toBeFocused();
        await page.getByRole('option', { name: /Newest first/ }).click();
        await expect(sort).toHaveAttribute('aria-expanded', 'false');
        await expect(search).toBeHidden();

        await page.setViewportSize({ width: 1280, height: 844 });
        await sort.click();
        await expect(search).toBeFocused();
    });
});

test('phone fullscreen dialogs keep their surface and controls usable with the keyboard', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
        const viewport = Object.assign(new EventTarget(), {
            width: innerWidth, height: innerHeight, offsetTop: 0, offsetLeft: 0, scale: 1,
        });
        Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    });
    await openResponsiveChat(page, 'blank', 'dark');
    const setFrame = (height: number, offsetTop = 0) => page.evaluate(({ height, offsetTop }) => {
        Object.assign(window.visualViewport!, { height, offsetTop });
        window.visualViewport!.dispatchEvent(new Event('resize'));
    }, { height, offsetTop });

    const check = async (name: string, inputName: string, fixedControlName: string) => {
        const dialog = page.getByRole('dialog', { name, exact: true });
        const input = dialog.getByRole('textbox', { name: inputName, exact: true });
        const control = dialog.getByRole('button', { name: fixedControlName, exact: true });
        const rect = () => dialog.evaluate(element => {
            const { top, height } = element.getBoundingClientRect();
            return { top, height };
        });
        const isAboveKeyboard = () => control.evaluate(element => {
            const { top, bottom } = element.getBoundingClientRect();
            const viewport = window.visualViewport!;
            return top >= viewport.offsetTop - 1 && bottom <= viewport.offsetTop + viewport.height + 1;
        });
        await input.focus();
        await expect.poll(async () => (await rect()).height).toBeCloseTo(844, 0);
        for (const offset of [0, 74]) {
            await setFrame(360, offset);
            await expect.poll(async () => (await rect()).top).toBeCloseTo(offset, 0);
            await expect.poll(async () => (await rect()).height).toBeCloseTo(844, 0);
            await expect.poll(isAboveKeyboard).toBe(true);
            await expect(input).toBeFocused();
        }
        await setFrame(844);
        await expect.poll(async () => (await rect()).top).toBeCloseTo(0, 0);
        await expect.poll(async () => (await rect()).height).toBeCloseTo(844, 0);
        await control.click();
        await expect(dialog).toBeHidden();
    };

    await page.getByRole('button', { name: /^Open tabs, current:/ }).click();
    await check('Open tabs', 'Search open tabs', 'Done');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Current model', exact: true }).click();
    await page.getByRole('button', { name: 'Open full catalog', exact: true }).click();
    await check('Model catalog', 'Search models', 'Close model catalog');
});

test.describe('responsive modal layouts', () => {
    for (const theme of themes) test(`${theme} dialogs follow Safari keyboard height and panning`, async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.addInitScript(() => {
            const viewport = Object.assign(new EventTarget(), {
                width: innerWidth, height: innerHeight, offsetTop: 0, offsetLeft: 0, scale: 1,
            });
            Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
        });
        await openResponsiveChat(page, theme, 'light', false);
        const welcome = page.locator('[data-welcome-card]');
        await expect(welcome).toBeVisible();
        await expect(welcome.locator('.welcome-handle')).toBeVisible();
        await expect.poll(() => welcome.evaluate(el => {
            const r = el.getBoundingClientRect();
            return Math.abs(r.bottom - innerHeight) <= 1 && Math.abs(r.width - innerWidth) <= 1;
        })).toBe(true);
        const dismiss = welcome.getByRole('button', { name: 'Dismiss welcome' });
        expect((await dismiss.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        expect((await dismiss.boundingBox())!.width).toBeGreaterThanOrEqual(44);
        await welcome.getByRole('button', { name: 'Use an existing API key', exact: true }).click();
        await welcome.getByLabel('OpenRouter API key', { exact: true }).focus();
        await page.evaluate(() => {
            Object.assign(window.visualViewport!, { height: 320, offsetTop: 74 });
            window.visualViewport!.dispatchEvent(new Event('resize'));
        });
        await expect.poll(() => welcome.evaluate(el => {
            const r = el.getBoundingClientRect();
            // The sheet follows the bottom edge of Safari's visible frame.
            return r.top >= 73 && Math.abs(r.bottom - 394) <= 1 &&
                Math.abs(r.left) <= 1 && Math.abs(r.right - innerWidth) <= 1;
        })).toBe(true);
        const save = welcome.getByRole('button', { name: 'Save', exact: true });
        const keyInput = welcome.getByLabel('OpenRouter API key', { exact: true });
        for (const control of [save, keyInput, dismiss]) {
            await expect.poll(() => control.evaluate(el => {
                const r = el.getBoundingClientRect();
                const viewport = window.visualViewport!;
                return r.top >= viewport.offsetTop - 1 && r.bottom <= viewport.offsetTop + viewport.height + 1;
            })).toBe(true);
        }
        await keyInput.fill('invalid-audit-key');
        await save.click();
        await expect(welcome.getByRole('alert')).toBeVisible();
        await expect(keyInput).toHaveAttribute('aria-invalid', 'true');
        await keyInput.fill('');
        await captureChat(page, info, `modal-${theme}-light-390x844-keyboard-welcome`);
        await page.evaluate(() => {
            Object.assign(window.visualViewport!, { height: 844, offsetTop: 0 });
            window.visualViewport!.dispatchEvent(new Event('resize'));
        });
        await page.getByRole('button', { name: 'Dismiss welcome' }).click();
        await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
        await page.getByRole('button', { name: 'Create a project', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'New Project', exact: true });
        await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('Keyboard-safe project');
        const setFrame = async (height: number, offsetTop: number, scale = 1) => {
            await page.evaluate(({ height, offsetTop, scale }) => {
                Object.assign(window.visualViewport!, { width: innerWidth, height, offsetTop, scale });
                window.visualViewport!.dispatchEvent(new Event('resize'));
                window.visualViewport!.dispatchEvent(new Event('scroll'));
            }, { height, offsetTop, scale });
        };
        const fitsFrame = (name: string) => page.getByRole('dialog', { name, exact: true }).evaluate(element => {
            const viewport = window.visualViewport!;
            const r = element.getBoundingClientRect();
            return r.top >= viewport.offsetTop - 1 && r.bottom <= viewport.offsetTop + viewport.height + 1;
        });
        for (const offset of [74, 110]) {
            await setFrame(320, offset);
            await expect.poll(() => fitsFrame('New Project')).toBe(true);
            await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
        }
        await captureChat(page, info, `modal-${theme}-light-390x844-keyboard-project`);
        await setFrame(844, 0);
        await setFrame(422, 100, 2);
        await expect.poll(() => dialog.evaluate(el => !el.getAttribute('style')?.includes('!important'))).toBe(true);
        await setFrame(844, 0);
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        await page.keyboard.press('ControlOrMeta+k');
        await setFrame(320, 74);
        // Phone search stays full height (the keyboard covers the end of the
        // results), but follows the visible frame and keeps its controls and
        // first choices above the keyboard.
        const search = page.getByRole('dialog', { name: 'Command palette', exact: true });
        await expect.poll(() => search.evaluate(el => {
            const r = el.getBoundingClientRect();
            return Math.abs(r.top - 74) <= 1 && r.bottom >= innerHeight - 1;
        })).toBe(true);
        for (const control of [
            search.getByRole('combobox'),
            search.getByRole('button', { name: 'Close search', exact: true }),
            search.getByRole('option').nth(0),
            search.getByRole('option').nth(1),
        ]) {
            await expect.poll(() => control.evaluate(el => {
                const r = el.getBoundingClientRect();
                const viewport = window.visualViewport!;
                return r.top >= viewport.offsetTop - 1 && r.bottom <= viewport.offsetTop + viewport.height + 1;
            })).toBe(true);
        }
        // The results reserve the covered height, so the last row can scroll clear.
        await expect.poll(() => search.locator('.or3-palette-results').evaluate(el => {
            const viewport = window.visualViewport!;
            const covered = el.getBoundingClientRect().bottom - (viewport.offsetTop + viewport.height);
            const zoom = Number.parseFloat(getComputedStyle(document.body).zoom) || 1;
            return Number.parseFloat(getComputedStyle(el).paddingBottom) * zoom >= covered - 1;
        })).toBe(true);
        await expect(page.locator('.or3-palette-preview')).toBeHidden();
        await expectSearchChoicesVisible(page);
        await captureChat(page, info, `modal-${theme}-light-390x844-keyboard-search`);
        await page.setViewportSize({ width: 844, height: 390 });
        await setFrame(190, 0);
        const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
        const closeSearch = palette.getByRole('button', { name: 'Close search', exact: true });
        await expect(closeSearch).toBeVisible();
        await expect.poll(() => palette.getByRole('option').first().evaluate(el => {
            const r = el.getBoundingClientRect();
            return r.top >= 0 && r.bottom <= 190;
        })).toBe(true);
        await palette.getByRole('button', { name: 'Show result actions', exact: true }).click();
        await expect(palette.getByRole('group', { name: 'Result actions (active)', exact: true })).toBeVisible();
        await palette.getByRole('button', { name: 'Return to search results', exact: true }).click();
        await expect(palette.getByRole('option').first()).toBeVisible();
        await captureChat(page, info, `modal-${theme}-light-844x390-keyboard-landscape-search`);
        await closeSearch.click();
        await expect(palette).toBeHidden();

        // The keyboard can compact the modal without a layout media query
        // changing. Its dashboard content must follow the same gutter.
        await page.setViewportSize({ width: 1280, height: 900 });
        await openThemeStudio(page, false);
        await setFrame(320, 74);
        await expect(page.getByRole('dialog', { name: 'Appearance', exact: true }))
            .toHaveAttribute('data-compact-viewport', 'short');
        await expectDashboardGuttersAligned(page);
        await captureChat(page, info, `modal-${theme}-light-keyboard-dashboard-gutters`);
    });

    for (const theme of themes) for (const mode of modes) {
        test(`${theme} ${mode} dialogs fit phones, tablets, desktops and short screens`, async ({ page }, info) => {
            test.setTimeout(180_000);
            await page.setViewportSize({ width: 390, height: 844 });
            await openResponsiveChat(page, theme, mode);
            await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
            const projectTrigger = page.getByRole('button', { name: 'Create a project', exact: true });
            await projectTrigger.focus();
            await projectTrigger.click();
            const project = page.getByRole('dialog', { name: 'New Project', exact: true });
            await project.getByRole('textbox', { name: 'Title', exact: true }).fill('Responsive project');
            await project.getByRole('textbox', { name: 'Brief', exact: true }).fill('Long project brief '.repeat(50));
            for (const size of chatViewports) {
                await page.setViewportSize(size);
                await captureChat(page, info, `modal-${theme}-${mode}-${size.width}x${size.height}-project`);
                await expectDialogFits(page, 'New Project');
            }
            await page.setViewportSize({ width: 390, height: 320 });
            await expectDialogFocusLoop(page, 'New Project');
            await project.getByRole('button', { name: 'Cancel', exact: true }).click();
            await expect(project).toBeHidden();
            // Resizing closed the mobile drawer; restoration must choose a visible control.
            await expect(page.getByRole('button', { name: 'Open sidebar', exact: true })).toBeFocused();

            await runPaletteCommand(page, 'Open dashboard');
            for (const size of chatViewports) {
                await page.setViewportSize(size);
                await captureChat(page, info, `modal-${theme}-${mode}-${size.width}x${size.height}-dashboard`);
                await expectDialogFits(page, 'Dashboard');
            }
            await page.getByRole('dialog', { name: 'Dashboard', exact: true }).getByRole('button', { name: 'Close dashboard', exact: true }).click();
            await expect(page.getByRole('dialog', { name: 'Dashboard', exact: true })).toBeHidden();

            await runPaletteCommand(page, 'New system prompt');
            await expect(page.locator('[data-test="system-prompts-editor"]')).toBeVisible();
            for (const size of chatViewports) {
                await page.setViewportSize(size);
                await captureChat(page, info, `modal-${theme}-${mode}-${size.width}x${size.height}-prompt-editor`);
                await expectDialogFits(page, 'System Prompts');
            }
            const prompts = page.getByRole('dialog', { name: 'System Prompts', exact: true });
            await prompts.getByRole('textbox', { name: 'Prompt title', exact: true }).fill('Responsive library prompt');
            await prompts.getByRole('button', { name: 'Back to list', exact: true }).click();
            await prompts.getByRole('button', { name: 'Back to prompts', exact: true }).click();
            for (const size of chatViewports) {
                await page.setViewportSize(size);
                await captureChat(page, info, `modal-${theme}-${mode}-${size.width}x${size.height}-prompt-library`);
                await expectDialogFits(page, 'System Prompts');
                await expect(prompts.getByRole('button', { name: 'Prompt actions', exact: true })).toBeInViewport();
            }
            await page.getByRole('button', { name: 'Close system prompts', exact: true }).click();
            await expect(page.getByRole('dialog', { name: 'System Prompts', exact: true })).toBeHidden();

            await page.keyboard.press('ControlOrMeta+k');
            for (const size of chatViewports) {
                await page.setViewportSize(size);
                await captureChat(page, info, `modal-${theme}-${mode}-${size.width}x${size.height}-search`);
                await expectDialogFits(page, 'Command palette');
                await expect(page.getByRole('listbox', { name: 'Search results' })).toBeInViewport();
                if (size.height <= 500) await expect(page.locator('.or3-palette-preview')).toBeHidden();
                if (size.height === 320) await expectSearchChoicesVisible(page);
            }
            await page.setViewportSize({ width: 390, height: 320 });
            const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
            const dashboardResult = palette.getByRole('option', { name: /^Open dashboard / });
            await expect(dashboardResult).toBeVisible();
            await palette.getByRole('combobox').fill('Responsive library prompt');
            // The prompt also exists in the unfiltered list. Wait for this query's
            // results before navigating so the debounced update cannot reset selection.
            await expect(dashboardResult).toHaveCount(0);
            await expect(palette.getByRole('status')).toHaveText(/^\d+ results? available$/);
            const promptResult = palette.getByRole('option', { name: /^Responsive library prompt / }).first();
            await expect(promptResult).toBeVisible();
            for (let move = 0; move < 8 && await promptResult.getAttribute('aria-selected') !== 'true'; move++) {
                await page.keyboard.press('ArrowDown');
            }
            await expect(promptResult).toHaveAttribute('aria-selected', 'true');
            // Mobile record actions now live in the result-preview sheet,
            // rather than the desktop's inline More action tray.
            await promptResult.click();
            const preview = page.getByRole('dialog', { name: 'Result preview', exact: true });
            await expect(preview).toBeVisible();
            await expectDialogFits(page, 'Result preview');
            const secondary = preview.getByRole('button', { name: 'Open prompt library', exact: true });
            await secondary.focus();
            await expect(secondary).toBeFocused();
            await expect(secondary).toBeInViewport({ ratio: 1 });
            await captureChat(page, info, `modal-${theme}-${mode}-390x320-search-expanded-actions`);
            await preview.getByRole('button', { name: 'Close preview', exact: true }).click();
            await expect(preview).toBeHidden();
            await expect(palette).toBeVisible();
            await palette.getByRole('combobox').focus();
            await expect(secondary).toBeHidden();
            await page.keyboard.press('Escape');
        });
    }

    for (const theme of themes) {
        test(`${theme} documentation navigation has reachable dismissal and a focus trap`, async ({ page }, info) => {
            test.setTimeout(60_000);
            await page.setViewportSize({ width: 390, height: 844 });
            await openResponsiveChat(page, theme, 'light');
            await page.goto('/documentation/start/overview');
            const trigger = page.getByRole('button', { name: 'Open navigation', exact: true });
            await expect(trigger).toBeVisible({ timeout: 30_000 });
            const dialog = page.getByRole('dialog', { name: 'Documentation navigation', exact: true });
            await expect(async () => {
                if (!await dialog.isVisible()) await trigger.click();
                await expect(dialog).toBeVisible({ timeout: 1000 });
            }).toPass({ timeout: 30_000 });
            const close = dialog.getByRole('button', { name: 'Close navigation', exact: true });
            await expect(close).toBeVisible();
            for (const size of [{ width: 320, height: 568 }, { width: 390, height: 320 }]) {
                await page.setViewportSize(size);
                await captureChat(page, info, `modal-${theme}-light-${size.width}x${size.height}-documentation`);
                await expectDialogFits(page, 'Documentation navigation');
                await expect(close).toBeInViewport({ ratio: 1 });
                await expectDialogFocusLoop(page, 'Documentation navigation');
            }
            await close.click();
            await expect(dialog).toBeHidden();
            await expect(page.getByRole('button', { name: 'Open navigation', exact: true })).toBeFocused();
        });

        test(`${theme} mobile sheets and tab switcher keep keyboard focus inside`, async ({ page }, info) => {
            test.setTimeout(60_000);
            await page.setViewportSize({ width: 390, height: 844 });
            await openResponsiveChat(page, theme, 'light');
            await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
            const more = page.getByRole('button', { name: 'More options', exact: true });
            await more.focus();
            await more.click();
            // A visible sheet must also receive pointer input. The default modal
            // overlay previously covered every row and dismissed More on activation.
            await page.getByRole('button', { name: 'My Info', exact: true }).click();
            await expect(page.getByRole('dialog', { name: 'About OR3', exact: true })).toBeVisible();
            await page.getByRole('button', { name: 'Back to More', exact: true }).click();
            await expect(page.getByRole('dialog', { name: 'More', exact: true })).toBeVisible();
            for (const size of [{ width: 320, height: 568 }, { width: 390, height: 320 }]) {
                await page.setViewportSize(size);
                await captureChat(page, info, `modal-${theme}-light-${size.width}x${size.height}-more`);
                await expectDialogFits(page, 'More');
                await expectDialogFocusLoop(page, 'More');
            }
            await page.keyboard.press('Escape');
            await expect(page.getByRole('dialog', { name: 'More', exact: true })).toBeHidden();
            await expect(more).toBeFocused();
            await page.keyboard.press('Escape');
            const tabs = page.getByRole('button', { name: /^Open tabs, current:/ });
            await tabs.focus();
            await tabs.click();
            for (const size of [{ width: 320, height: 568 }, { width: 390, height: 320 }]) {
                await page.setViewportSize(size);
                await captureChat(page, info, `modal-${theme}-light-${size.width}x${size.height}-tabs`);
                await expectDialogFits(page, 'Open tabs');
            }
            await page.setViewportSize({ width: 1440, height: 900 });
            await expect(page.getByRole('dialog', { name: 'Open tabs', exact: true })).toBeHidden();
            await expect(page.locator('.workspace-tab').first()).toBeVisible();
            await page.setViewportSize({ width: 390, height: 320 });
            await tabs.click();
            await expectDialogFocusLoop(page, 'Open tabs');
            await page.keyboard.press('Escape');
            await expect(page.getByRole('dialog', { name: 'Open tabs', exact: true })).toBeHidden();
            await expect(tabs).toBeFocused();
        });

        test(`${theme} model catalog nested dialogs dismiss one layer and retain focus`, async ({ page }, info) => {
            test.setTimeout(180_000);
            await page.setViewportSize({ width: 390, height: 844 });
            await page.route('**/api/__or3-e2e/models*', route => route.fulfill({ json: {
                data: [{ id: 'audit/model', canonical_slug: 'audit/model', name: 'Audit model',
                    description: 'Long model description '.repeat(70), context_length: 32000, created: 1,
                    default_parameters: null, per_request_limits: null, supported_voices: null, endpoints: ['/api/v1/chat/completions'],
                    links: { details: '/fixture/audit-model' }, supported_parameters: [],
                    top_provider: { context_length: 32000, max_completion_tokens: 8192, is_moderated: false },
                    architecture: { modality: 'text->text', input_modalities: ['text'], output_modalities: ['text'] },
                    pricing: { prompt: '0', completion: '0' } }],
                links: { next: null }, total_count: 1,
            } }));
            await openResponsiveChat(page, theme, 'dark', true, false);
            await page.getByRole('button', { name: 'Settings', exact: true }).last().click();
            await page.getByRole('button', { name: /^Model catalog/ }).click();
            const catalog = page.getByRole('dialog', { name: 'Model catalog', exact: true });
            await expect(catalog).toBeVisible();
            for (const size of chatViewports) {
                await page.setViewportSize(size);
                await captureChat(page, info, `modal-${theme}-dark-${size.width}x${size.height}-catalog`);
                await expectDialogFits(page, 'Model catalog');
                await expect(catalog.getByRole('listitem').first()).toBeInViewport();
            }
            await page.setViewportSize({ width: 390, height: 844 });
            const filterTrigger = catalog.getByRole('button', { name: 'Open filters', exact: true });
            await filterTrigger.focus();
            await filterTrigger.click();
            await page.setViewportSize({ width: 390, height: 320 });
            await captureChat(page, info, `modal-${theme}-dark-390x320-catalog-filters`);
            await expectDialogFits(page, 'Filters');
            await expectDialogFocusLoop(page, 'Filters');
            await page.keyboard.press('Escape');
            await expect(page.getByRole('dialog', { name: 'Filters', exact: true })).toBeHidden();
            await expect(catalog).toBeVisible();
            await expect(filterTrigger).toBeFocused();
            await catalog.getByRole('listitem').first().click();
            await captureChat(page, info, `modal-${theme}-dark-390x320-catalog-details`);
            await expectDialogFits(page, 'Model details');
            await expectDialogFocusLoop(page, 'Model details');
            await page.keyboard.press('Escape');
            await expect(page.getByRole('dialog', { name: 'Model details', exact: true })).toBeHidden();
            await expect(catalog).toBeVisible();
        });

        test(`${theme} image preview is a keyboard accessible bounded modal`, async ({ browser, browserName }, info) => {
            test.setTimeout(90_000);
            const options = { viewport: { width: 390, height: 844 }, hasTouch: true };
            const profile = browserName === 'webkit' ? info.outputPath('image-browser-profile') : null;
            const context = profile ? await webkit.launchPersistentContext(profile, options) : await browser.newContext(options);
            const page = context.pages()[0] ?? await context.newPage();
            try {
                await openResponsiveChat(page, theme, 'light');
                await runPaletteCommand(page, 'Open image library');
                await page.locator('input[type="file"]').setInputFiles({
                    name: 'Responsive preview.png', mimeType: 'image/png',
                    buffer: await readFile('public/screenshots/blank-theme-preview.png'),
                });
                const trigger = page.getByRole('button', { name: 'View Responsive preview.png', exact: true }).first();
                await expect(trigger).toBeVisible({ timeout: 15_000 });
                // The card swaps its loading button for the image button, so
                // wait for the control that focus has to return to.
                await expect(trigger.getByRole('img')).toBeVisible();
                await trigger.focus();
                await trigger.click();
                const preview = page.getByRole('dialog', { name: 'Image preview', exact: true });
                await expect(preview).toBeVisible();
                for (const size of [{ width: 320, height: 568 }, { width: 390, height: 320 }, { width: 844, height: 390 }, { width: 1920, height: 1080 }]) {
                    await page.setViewportSize(size);
                    await captureChat(page, info, `modal-${theme}-light-${size.width}x${size.height}-image-preview`);
                    await expectDialogFits(page, 'Image preview');
                    await expect(preview.getByRole('button', { name: 'Close image preview', exact: true })).toBeInViewport({ ratio: 1 });
                    await expect(preview.getByRole('img', { name: 'Responsive preview.png', exact: true })).toBeInViewport({ ratio: 1 });
                }
                await page.setViewportSize({ width: 390, height: 320 });
                await expectDialogFocusLoop(page, 'Image preview');
                // Tabbing quickly leaves toolbar tooltips animating out, and a
                // leaving tooltip is still the layer that receives Escape.
                await expect(page.getByRole('tooltip')).toHaveCount(0);
                await page.keyboard.press('Escape');
                await expect(preview).toBeHidden();
                await expect(trigger).toBeFocused();
                await trigger.click();
                await expect(preview.getByRole('img', { name: 'Responsive preview.png', exact: true })).toBeVisible();
                await preview.getByRole('button', { name: 'Close image preview', exact: true }).click();
                await expect(preview).toBeHidden();
            } finally {
                await context.close();
                if (profile) await rm(profile, { recursive: true, force: true });
            }
        });

        test(`${theme} nested prompt confirmation confines focus and cancels safely`, async ({ page }, info) => {
            test.setTimeout(90_000);
            await page.setViewportSize({ width: 320, height: 568 });
            await openResponsiveChat(page, theme, 'light');
            await runPaletteCommand(page, 'New system prompt');
            const parent = page.getByRole('dialog', { name: 'System Prompts', exact: true });
            await parent.getByRole('textbox', { name: 'Prompt title', exact: true }).fill('Responsive prompt ' + 'X'.repeat(160));
            await parent.getByRole('button', { name: 'Back to list', exact: true }).click();
            await parent.getByRole('button', { name: 'Back to prompts', exact: true }).click();
            await parent.getByRole('button', { name: 'Prompt actions', exact: true }).click();
            await page.getByRole('button', { name: 'Delete', exact: true }).click();
            const confirmation = page.getByRole('dialog', { name: 'Delete system prompt?', exact: true });
            await expect(confirmation).toBeVisible();
            await page.setViewportSize({ width: 390, height: 320 });
            await captureChat(page, info, `modal-${theme}-light-390x320-prompt-confirmation`);
            await expectDialogFits(page, 'Delete system prompt?');
            await expectDialogFocusLoop(page, 'Delete system prompt?');
            await page.keyboard.press('Escape');
            await expect(confirmation).toBeHidden();
            await expect(parent).toBeVisible();
            await expect(parent.getByRole('button', { name: 'Prompt actions', exact: true })).toBeVisible();
        });
    }
});

async function openThemeStudio(page: Page, isMobile: boolean, path = '/chat'): Promise<void> {
    await page.context().addCookies([
        {
            name: 'or3_workspace_profile_v1',
            value: encodeURIComponent(
                JSON.stringify({
                    version: 1,
                    workspaceId: 'local',
                    profileId: 'standard-or3',
                })
            ),
            domain: '127.0.0.1',
            path: '/',
        },
    ]);
    await page.addInitScript(() => {
        localStorage.removeItem('or3:user-theme-overrides:light');
        localStorage.removeItem('or3:user-theme-overrides:dark');
        localStorage.removeItem('or3:user-theme-accessibility');
    });
    // The first-run card opens after an async storage read, so it can cover the
    // page at any later step. Dismiss it whenever it first blocks an action.
    const dismissWelcome = page.getByRole('button', { name: 'Dismiss welcome' });
    await page.addLocatorHandler(dismissWelcome, () => dismissWelcome.click(), { times: 1 });
    await page.goto(path);

    const readyInput = path.startsWith('/docs/') ? 'Document title' : 'Message input';
    await expect(page.getByRole('textbox', { name: readyInput, exact: true }).first())
        .toBeVisible({ timeout: 30_000 });

    // Phones open the dashboard from the navigation below the composer; the
    // desktop rail keeps its own button.
    const dashboardScope = isMobile
        ? page.getByRole('navigation', { name: 'Chat navigation', exact: true })
        : page;
    const dashboard = dashboardScope.getByRole('button', {
        name: 'Dashboard',
        exact: true,
    });
    await expect(dashboard).toBeVisible({ timeout: 30_000 });
    await dashboard.click();

    // The dashboard dialog is titled after its current page.
    const title = page.getByRole('tablist', { name: 'Theme settings sections' });
    if (await title.isVisible()) return;

    // Wide screens list sections in the dashboard sidebar; narrow ones show the grid.
    const settings = page.locator('#dashboard-sidebar, #dashboard-plugin-grid').getByRole('button', {
        name: 'Settings',
        exact: true,
    });
    await expect(settings).toBeVisible({ timeout: 30_000 });
    await settings.click();

    const themeSettings = page
        .getByRole('dialog', { name: 'Settings' })
        .getByRole('button', { name: /^Appearance/ });
    await expect(themeSettings).toBeVisible({ timeout: 30_000 });
    await themeSettings.click();
    await expect(title).toBeVisible({ timeout: 30_000 });
}

async function selectThemeAndMode(
    page: Page,
    theme: ThemeName,
    mode: ColorMode
): Promise<void> {
    await page.getByRole('tab', { name: 'Theme' }).click();
    await page.locator(`#dashboard-theme-btn-${theme}`).click();

    const root = page.locator('html');
    await expect(root).toHaveAttribute('data-theme', theme);

    await page
        .getByRole('button', {
            name: mode === 'light' ? 'Light' : 'Dark',
            exact: true,
        })
        .click();
    await expect.poll(async () =>
        root.evaluate((element) => element.classList.contains('dark'))
    ).toBe(mode === 'dark');
}

for (const theme of themes) {
    test(`${theme} dashboard page gutters follow the modal on short screens`, async ({ page }, info) => {
        test.setTimeout(90_000);
        await page.setViewportSize({ width: 1280, height: 900 });
        await openResponsiveChat(page, theme, 'light');
        await openThemeStudio(page, false);
        for (const mode of modes) {
            await page.setViewportSize({ width: 1280, height: 900 });
            await selectThemeAndMode(page, theme, mode);
            for (const size of [
                { width: 1280, height: 900 },
                { width: 844, height: 390 },
                { width: 640, height: 480 },
                { width: 390, height: 320 },
            ]) {
                await page.setViewportSize(size);
                await expectDialogFits(page, 'Appearance');
                await expectDashboardGuttersAligned(page);
            }
            // Typography changes must not move content away from the modal's
            // fixed title gutter, including Cyberpunk's different root size.
            await page.setViewportSize({ width: 1280, height: 900 });
            await page.getByRole('tab', { name: 'Typography', exact: true }).click();
            await page.getByRole('slider', { name: /Base font size/ }).press('End');
            await expect.poll(() => cssVariable(page, '--app-font-size-root')).toBe('24px');
            await expectDashboardGuttersAligned(page);
            await page.setViewportSize({ width: 844, height: 390 });
            await expectDashboardGuttersAligned(page);
            await captureChat(page, info, `dashboard-${theme}-${mode}-compact-gutters`);
        }
    });
}

async function cssVariable(page: Page, name: string): Promise<string> {
    return page.locator('html').evaluate(
        (element, variable) =>
            getComputedStyle(element).getPropertyValue(variable).trim(),
        name
    );
}

async function expectWorkspaceTabTextFits(
    page: Page,
    expectedHeight: string,
    expectedLineHeight = '16.25px'
): Promise<void> {
    const tab = page.locator('.workspace-tab').first();
    const title = tab.locator('.workspace-tab-title');
    await expect.poll(async () => parseFloat(await tab.evaluate(element => getComputedStyle(element).height)))
        .toBeCloseTo(parseFloat(expectedHeight), 1);
    await expect(title).toHaveCSS('line-height', expectedLineHeight);

    const bounds = await tab.evaluate((element) => {
        const title = element.querySelector<HTMLElement>('.workspace-tab-title');
        if (!title) return null;
        title.textContent = 'gyp';
        const tabBounds = element.getBoundingClientRect();
        const titleBounds = title.getBoundingClientRect();
        return {
            titleTop: titleBounds.top - tabBounds.top,
            titleBottom: titleBounds.bottom - tabBounds.top,
            tabHeight: tabBounds.height,
            textOverflows: title.scrollHeight > title.clientHeight,
        };
    });

    expect(bounds).not.toBeNull();
    expect(bounds!.titleTop).toBeGreaterThan(0);
    expect(bounds!.titleBottom).toBeLessThanOrEqual(bounds!.tabHeight);
    expect(bounds!.textOverflows).toBe(false);
}

test.setTimeout(120_000);

test.describe('chat responsive layout', () => {
    for (const mode of modes) test(`blank ${mode} mobile sign-in label fits without wrapping`, async ({ page }, info) => {
        test.skip(process.env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS !== 'true', 'Requires the gated provider UI fixture');
        await openResponsiveChat(page, 'blank', mode);
        await page.goto('/__or3-mobile-auth-test');
        const dialog = page.getByRole('dialog', { name: 'Welcome back', exact: true });
        const signIn = dialog.getByRole('button', { name: 'Sign in', exact: true });
        const email = dialog.getByLabel('Email', { exact: true });
        const password = dialog.getByLabel('Password', { exact: true });
        await expect(email).toBeVisible();
        await expect(password).toBeVisible();
        for (const width of [320, 390, 430]) {
            await page.setViewportSize({ width, height: 844 });
            await expect(signIn).toBeInViewport({ ratio: 1 });
            await expect.poll(() => signIn.evaluate(button => {
                const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
                while (walker.nextNode()) {
                    const node = walker.currentNode;
                    if (node.textContent?.trim() !== 'Sign in') continue;
                    const range = document.createRange();
                    range.selectNodeContents(node);
                    return range.getBoundingClientRect().height <= parseFloat(getComputedStyle(button).lineHeight) + 1;
                }
                return false;
            })).toBe(true);
            await expect.poll(async () =>
                (await dialog.getByRole('button', { name: 'Close', exact: true }).boundingBox())?.height ?? 0
            ).toBeGreaterThanOrEqual(44);
            await expectDialogFits(page, 'Welcome back');
            await captureChat(page, info, `sign-in-${mode}-${width}`);
        }
        await email.focus();
        await page.keyboard.press('Tab');
        await expect(password).toBeFocused();
        for (let index = 0; index < 7; index++) {
            await page.keyboard.press('Tab');
            await expect.poll(() => dialog.evaluate(element =>
                element.contains(document.activeElement)
            )).toBe(true);
        }
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(dialog).toBeHidden();
    });

    for (const mode of modes) test(`blank ${mode} mobile empty composer keeps its single-row layout`, async ({ page }, info) => {
        await openResponsiveChat(page, 'blank', mode);
        for (const width of [320, 390, 430, 767]) {
            await page.setViewportSize({ width, height: 844 });
            await expectComposerFits(page);
            const composer = page.locator('.chat-input-main:visible').first();
            await expect.poll(() => composer.evaluate(element => {
                const editor = element.querySelector('.chat-input-editor')!.getBoundingClientRect();
                return Array.from(element.querySelectorAll('button'))
                    .filter(button => button.getClientRects().length)
                    .every(button => {
                        const action = button.getBoundingClientRect();
                        return Math.abs((action.top + action.bottom - editor.top - editor.bottom) / 2) <= 2;
                    });
            })).toBe(true);
            await captureChat(page, info, `compact-empty-${mode}-${width}`);
        }
    });

    async function openChatWithMockKeyboard(page: Page, theme: (typeof chatThemes)[number]) {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.addInitScript(() => {
            const viewport = Object.assign(new EventTarget(), {
                width: innerWidth, height: innerHeight, offsetTop: 0, offsetLeft: 0, scale: 1,
            });
            Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
        });
        await openResponsiveChat(page, theme, 'light');
        const setVisualFrame = async (height: number, offsetTop: number, scale = 1) => {
            await page.evaluate(({ height, offsetTop, scale }) => {
                Object.assign(window.visualViewport!, { height, offsetTop, scale });
                window.visualViewport!.dispatchEvent(new Event('resize'));
                window.visualViewport!.dispatchEvent(new Event('scroll'));
            }, { height, offsetTop, scale });
        };
        const fitsVisualFrame = () => page.locator('.chat-input-main').first().evaluate((element) => {
            const viewport = window.visualViewport!;
            const r = element.getBoundingClientRect();
            return r.top >= viewport.offsetTop - 1 &&
                r.bottom <= viewport.offsetTop + viewport.height + 1 &&
                Array.from(element.querySelectorAll('button')).filter((button) => button.getClientRects().length)
                    .every((button) => {
                        const b = button.getBoundingClientRect();
                        return b.top >= viewport.offsetTop - 1 && b.bottom <= viewport.offsetTop + viewport.height + 1;
                    });
        });
        return { setVisualFrame, fitsVisualFrame };
    }

    for (const theme of chatThemes) phoneKeyboardTest(`${theme} mobile draft grows to show four lines with the keyboard open`, async ({ page }) => {
        const { setVisualFrame, fitsVisualFrame } = await openChatWithMockKeyboard(page, theme);
        const editor = page.getByRole('textbox', { name: 'Message input' }).first();
        // The phone shell only follows a software keyboard for a focused
        // field. Synthetic clipboard events also need the rich editor.
        await editor.focus();
        await expect(editor).toHaveClass(/\bProseMirror-focused\b/);
        await setVisualFrame(360, 74);
        await expect.poll(fitsVisualFrame).toBe(true);
        await expect.poll(() => page.locator('#page-container').evaluate(el => el.getBoundingClientRect().height)).toBeCloseTo(360, 0);
        const scrollport = page.locator('.chat-input-editor-container:visible').first();
        const draftSize = () => scrollport.evaluate(el => ({
            height: el.clientHeight, overflow: el.scrollHeight - el.clientHeight,
        }));
        // Dispatch multiline paste through TipTap, without WebKit's
        // inconsistent synthetic Enter handling on contenteditable.
        const replaceDraft = (draft: string) => editor.evaluate((element, value) => {
            (element as HTMLElement).focus();
            const range = document.createRange();
            range.selectNodeContents(element);
            const selection = window.getSelection()!;
            selection.removeAllRanges();
            selection.addRange(range);
            const clipboardData = new DataTransfer();
            clipboardData.setData('text/plain', value);
            element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
        }, draft);
        await replaceDraft('First line');
        await expect(editor).toContainText('First line');
        const singleLineHeight = (await draftSize()).height;
        await replaceDraft('First line\nSecond line\nThird line\nFourth line');
        await expect(editor.locator('p')).toHaveCount(4);
        await expect.poll(async () => (await draftSize()).height).toBeGreaterThan(singleLineHeight);
        expect((await draftSize()).overflow).toBeLessThanOrEqual(1);
        await expect.poll(fitsVisualFrame).toBe(true);
        await replaceDraft('Safari keyboard draft '.repeat(60));
        await expect(editor).toContainText('Safari keyboard draft');
        await expect.poll(async () => (await draftSize()).overflow).toBeGreaterThan(0);
        expect(await scrollport.evaluate(el => {
            el.scrollTop = el.scrollHeight;
            const canScroll = el.scrollTop > 0;
            el.scrollTop = 0;
            return canScroll && el.scrollTop === 0;
        })).toBe(true);
    });

    for (const theme of chatThemes) phoneKeyboardTest(`${theme} composer follows the visible viewport when Safari opens its keyboard`, async ({ page }, info) => {
        const { setVisualFrame, fitsVisualFrame } = await openChatWithMockKeyboard(page, theme);
        const editor = page.getByRole('textbox', { name: 'Message input' }).first();
        await editor.fill('Safari keyboard draft '.repeat(60));
        await setVisualFrame(360, 74);
        await expect.poll(fitsVisualFrame).toBe(true);
        await expect.poll(() => page.locator('#page-container').evaluate(el => el.getBoundingClientRect().height)).toBeCloseTo(360, 0);
        await captureChat(page, info, 'safari-keyboard-visible-frame');
        // During Done, WebKit can report the previous pan (or overshoot it)
        // even as the visible area grows back under a still-focused editor.
        await setVisualFrame(640, 520);
        const shell = page.locator('#page-container');
        await expect.poll(() => shell.evaluate(el => el.getBoundingClientRect().height)).toBeCloseTo(640, 0);
        expect(await shell.evaluate(el => el.getBoundingClientRect().top)).toBeLessThanOrEqual(110);
        await setVisualFrame(844, 520);
        await expect.poll(() => shell.evaluate(el => el.getBoundingClientRect().top)).toBeCloseTo(0, 0);
        await expect(editor).toBeFocused();
        await setVisualFrame(360, 110);
        await expect.poll(fitsVisualFrame).toBe(true);
        await page.setViewportSize({ width: 844, height: 390 });
        await setVisualFrame(190, 0);
        await expect.poll(fitsVisualFrame).toBe(true);
        await captureChat(page, info, 'safari-landscape-keyboard-visible-frame');
        // Expanded landscape Safari chrome can leave just 56 CSS pixels.
        await setVisualFrame(56, 0);
        await expect.poll(fitsVisualFrame).toBe(true);
        await captureChat(page, info, 'safari-smallest-keyboard-visible-frame');
        await page.setViewportSize({ width: 390, height: 844 });
        await setVisualFrame(844, 0);
        await expectComposerFits(page);
        await expect(editor).toContainText('Safari keyboard draft');
        // Pinch zoom must retain normal layout and permit viewport panning.
        await setVisualFrame(422, 100, 2);
        await expect.poll(() => page.locator('#page-container').evaluate(el => el.getBoundingClientRect().height)).toBeCloseTo(844, 0);
    });

    for (const theme of chatThemes) {
        for (const mode of modes) {
            test(`${theme} ${mode} keeps drafts and split-pane controls usable at every size`, async ({ page }, info) => {
                await openResponsiveChat(page, theme, mode);
                for (const viewport of chatViewports) {
                    await page.setViewportSize(viewport);
                    const input = page.getByRole('textbox', { name: 'Message input' }).first();
                    await input.fill('');
                    await expectComposerFits(page);
                    await captureChat(page, info, `empty-${viewport.width}x${viewport.height}`);
                    // Wrapped prose exercises internal scrolling without WebKit
                    // synthesizing Enter-to-send for fill() line breaks.
                    await input.fill('A long draft with several lines and an unbroken URL: https://example.com/' +
                        'long-path-segment'.repeat(30) + ' More draft content.'.repeat(100));
                    await expectComposerFits(page);
                    const editor = page.locator('.chat-input-editor-container:visible').first();
                    const overflow = await editor.evaluate((element) => ({
                        width: element.scrollWidth - element.clientWidth,
                        height: element.scrollHeight - element.clientHeight,
                    }));
                    expect(overflow.width).toBeLessThanOrEqual(1);
                    expect(overflow.height).toBeGreaterThan(0);
                    await captureChat(page, info, `draft-${viewport.width}x${viewport.height}`);
                }

                await page.setViewportSize({ width: 1440, height: 900 });
                await page.getByRole('textbox', { name: 'Message input' }).fill('');
                await page.getByRole('button', { name: 'New split', exact: true }).click();
                await expect(page.locator('.chat-input-main:visible')).toHaveCount(2);
                for (const viewport of [{ width: 1024, height: 768 }, { width: 768, height: 1024 }]) {
                    await page.setViewportSize(viewport);
                    await expectComposerFits(page);
                    await captureChat(page, info, `split-${viewport.width}x${viewport.height}`);
                }
            });
        }

        phoneAttachmentTest(`${theme} touch attachments and settings remain reachable`, async ({ page }, info) => {
            await openResponsiveChat(page, theme, 'light');
            const controls = page.locator('.chat-input-main')
                .getByRole('button', { name: /^(Add attachments|Settings|Send message)$/ });
            await expect(controls).toHaveCount(3);
            for (const button of await controls.all()) {
                const touch = await button.evaluate(element => {
                    if (!(element instanceof HTMLButtonElement)) throw new Error('Missing composer button');
                    const bounds = element.getBoundingClientRect();
                    const x = bounds.left + bounds.width / 2;
                    const y = bounds.top + bounds.height / 2;
                    return { paintedWidth: bounds.width, paintedHeight: bounds.height,
                        logicalWidth: element.offsetWidth, logicalHeight: element.offsetHeight,
                        zoom: Number.parseFloat(getComputedStyle(element).getPropertyValue('--app-ui-zoom')) || 1,
                        disabled: element.disabled,
                        // Check the compact painted controls, whose corners
                        // are clipped by their round shape.
                        extentsHitButton: [[-15, 0], [15, 0], [0, -15], [0, 15]].every(([dx, dy]) =>
                            element.contains(document.elementFromPoint(x + dx!, y + dy!))) };
                });
                // Controls remain square and their painted size follows the active scale.
                expect(Math.abs(touch.paintedWidth - touch.paintedHeight)).toBeLessThan(1);
                expect(touch.paintedWidth).toBeCloseTo(touch.logicalWidth * touch.zoom, 1);
                expect(touch.paintedHeight).toBeCloseTo(touch.logicalHeight * touch.zoom, 1);
                if (!touch.disabled) {
                    expect(touch.extentsHitButton).toBe(true);
                    await button.focus();
                    await expect(button).toBeFocused();
                }
            }

            const chooser = page.waitForEvent('filechooser');
            const attachmentBounds = (await page.getByRole('button', { name: 'Add attachments' }).boundingBox())!;
            // Exercise the edge of the compact attachment control.
            await page.mouse.click(attachmentBounds.x + attachmentBounds.width / 2 - 15,
                attachmentBounds.y + attachmentBounds.height / 2);
            await (await chooser).setFiles(Array.from({ length: 8 }, (_, index) => ({
                name: `attachment-${index}.png`, mimeType: 'image/png',
                // Distinct source bytes keep attachment identities independent.
                buffer: Buffer.concat([
                    draftPng,
                    Buffer.from([index]),
                ]),
            })));
            const remove = page.getByRole('button', { name: 'Remove image', exact: true });
            await expect(remove).toHaveCount(8);
            await expect(remove.first()).toHaveCSS('opacity', '1');
            await expectComposerFits(page);
            await captureChat(page, info, 'touch-attachments');
            const input = page.getByRole('textbox', { name: 'Message input' });
            await input.fill('A draft with attachments.\n'.repeat(30));
            for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 320 }]) {
                await page.setViewportSize(viewport);
                await expectComposerFits(page);
                await captureChat(page, info, `attachments-draft-${viewport.width}x${viewport.height}`);
            }
            await input.fill('');
            await page.setViewportSize({ width: 390, height: 844 });
            for (let index = 8; index > 0; index--) {
                await remove.first().click();
                await expect(remove).toHaveCount(index - 1);
            }

            await page.setViewportSize({ width: 430, height: 932 });
            await page.getByRole('button', { name: 'Settings', exact: true }).click();
            const settings = page.locator('.chat-settings-popover');
            await expect(settings).toBeInViewport({ ratio: 1 });
            await expect(page.getByRole('button', { name: 'Current model', exact: true })).toBeVisible();
            await page.getByRole('button', { name: 'Close chat settings' }).click();
            await page.setViewportSize({ width: 844, height: 390 });
            await page.getByRole('button', { name: 'Settings', exact: true }).click();
            await expect(settings).toBeInViewport({ ratio: 1 });
            await captureChat(page, info, 'landscape-settings');
            await page.getByRole('button', { name: 'Close chat settings' }).click();
            await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeFocused();
        });
    }

    test('opening mobile navigation preserves a search started in the first frame', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await openResponsiveChat(page, 'blank', 'light');
        const sidebar = page.getByTestId('sidebar');
        await expect(sidebar).toHaveAttribute('inert', '');
        // Focus search as soon as the drawer becomes interactive, before its
        // scheduled initial focus runs. A separate Playwright click can miss this frame.
        await sidebar.evaluate(root => {
            const observer = new MutationObserver(() => {
                if (root.hasAttribute('inert')) return;
                observer.disconnect();
                root.querySelector<HTMLInputElement>('input[aria-label="Filter sidebar by title"]')?.focus();
            });
            observer.observe(root, { attributeFilter: ['inert'] });
        });
        await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
        await expect(sidebar).not.toHaveAttribute('inert', '');
        await page.evaluate(() => new Promise<void>(resolve =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await page.keyboard.type('Garden');
        await expect(sidebar.getByRole('textbox', { name: 'Filter sidebar by title' })).toHaveValue('Garden');
    });

    test('mobile navigation contains focus and closes when the desktop becomes narrow', async ({ page }, info) => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await openResponsiveChat(page, 'blank', 'light');
        await page.setViewportSize({ width: 390, height: 844 });
        const sidebar = page.getByTestId('sidebar');
        await expect(sidebar).toHaveAttribute('inert', '');
        const open = page.getByRole('button', { name: 'Open sidebar', exact: true });
        await open.click();
        await expect.poll(() => sidebar.evaluate((element) => element.contains(document.activeElement)))
            .toBe(true);
        for (const viewport of [{ width: 390, height: 844 }, { width: 390, height: 320 }]) {
            await page.setViewportSize(viewport);
            for (let index = 0; index < 18; index++) {
                await page.keyboard.press('Tab');
                expect(await sidebar.evaluate((element) => element.contains(document.activeElement)))
                    .toBe(true);
                await expect(page.locator(':focus')).toBeInViewport({ ratio: 1 });
            }
            await captureChat(page, info, `mobile-navigation-${viewport.height}`);
        }
        await page.keyboard.press('Escape');
        await expect(sidebar).toHaveAttribute('inert', '');
        await expect(open).toBeFocused();
        await page.setViewportSize({ width: 768, height: 1024 });
        await expect(open).toBeHidden();
        await expect(sidebar).not.toHaveAttribute('inert', '');
        await expectComposerFits(page);
    });
});

for (const theme of themes) {
    // Blank sets tab titles on its 14px/20px body step; the other themes keep
    // the shared 13px * 1.25 line height.
    const tabLineHeight = theme === 'blank' ? '20px' : '16.25px';
    for (const mode of modes) {
        for (const viewport of viewports) {
            test.describe(`${theme} ${mode} ${viewport.name}`, () => {
                test('applies the appearance tokens live', async ({
                    browser,
                }) => {
                    const context = await browser.newContext({
                        viewport: {
                            width: viewport.width,
                            height: viewport.height,
                        },
                        isMobile: viewport.mobile,
                        hasTouch: viewport.mobile,
                    });
                    const page = await context.newPage();

                    try {
                        await openThemeStudio(page, viewport.mobile);
                        await selectThemeAndMode(page, theme, mode);

                        if (!viewport.mobile) {
                            await expectWorkspaceTabTextFits(
                                page,
                                '32px',
                                tabLineHeight
                            );
                        }

                        await page.getByRole('tab', { name: 'Shape' }).click();
                        const appearance = page.locator(
                            '#dashboard-theme-appearance-section'
                        );
                        const toggles = appearance.locator(
                            'input[type="checkbox"]'
                        );
                        await toggles.nth(0).check();
                        await appearance
                            .locator('#theme-density-preset')
                            .selectOption('compact');
                        await expect(page.locator('html')).toHaveAttribute(
                            'data-density',
                            'compact'
                        );
                        expect(
                            await cssVariable(
                                page,
                                '--app-control-height-small'
                            )
                        ).toBe('28px');
                        expect(
                            await cssVariable(page, '--app-space-section')
                        ).toBe('12px');

                        const densityControl = appearance.locator(
                            '#theme-density-preset'
                        );
                        await expect(densityControl).toHaveCSS(
                            'min-height',
                            viewport.mobile ? '44px' : '32px'
                        );

                        if (!viewport.mobile) {
                            await expectWorkspaceTabTextFits(page, '28px', tabLineHeight);
                            await expect(
                                page.locator('.workspace-chrome').first()
                            ).toHaveCSS('padding-top', '4px');
                            await expect(
                                page.locator('.page-link-btn').first()
                            ).toHaveCSS('min-height', '32px');

                            await appearance
                                .locator('#theme-density-preset')
                                .selectOption('spacious');
                            await expectWorkspaceTabTextFits(page, '36px', tabLineHeight);
                        }

                        await toggles.nth(1).check();
                        await appearance
                            .locator('#theme-elevation-preset')
                            .selectOption('flat');
                        await expect(page.locator('html')).toHaveAttribute(
                            'data-elevation',
                            'flat'
                        );
                        expect(
                            await cssVariable(page, '--app-elevation-low')
                        ).toBe('none');
                        expect(
                            await cssVariable(page, '--app-elevation-high')
                        ).toBe('none');

                        await page.getByRole('tab', { name: 'Advanced' }).click();
                        const focusSlider = page.getByLabel(
                            'Focus ring thickness'
                        );
                        await focusSlider.click();
                        await focusSlider.press('End');
                        await expect
                            .poll(() =>
                                cssVariable(page, '--app-focus-ring-width')
                            )
                            .toBe('4px');

                        await page
                            .getByLabel('Motion preference')
                            .selectOption('reduced');
                        await expect(page.locator('html')).toHaveAttribute(
                            'data-motion-resolved',
                            'reduced'
                        );
                        expect(
                            await cssVariable(
                                page,
                                '--app-motion-duration-fast'
                            )
                        ).toBe('100ms');

                        await page.getByRole('tab', { name: 'Theme' }).focus();
                        await expect.poll(() => page.getByRole('tab', { name: 'Theme' }).evaluate(element => {
                            const zoom = parseFloat(getComputedStyle(document.body).zoom) || 1;
                            return Math.abs(parseFloat(getComputedStyle(element).outlineWidth) * zoom - 4 * zoom);
                        })).toBeLessThan(1);
                        await expect(
                            page.getByRole('tab', { name: 'Theme' })
                        ).toHaveCSS('transition-duration', '0s');

                        if (!viewport.mobile) {
                            await page
                                .getByRole('button', {
                                    name: 'Close dashboard',
                                    exact: true,
                                })
                                .click();
                            const search = page.getByRole('textbox', {
                                name: 'Filter sidebar by title',
                            });
                            await search.click();
                            await expect(search).toHaveCSS(
                                'outline-style',
                                'none'
                            );
                        }
                    } finally {
                        await context.close().catch(() => undefined);
                    }
                });

                test('reduced motion changes typography without starting transitions', async ({ browser }) => {
                    const context = await browser.newContext({
                        viewport: { width: viewport.width, height: viewport.height },
                        isMobile: viewport.mobile,
                        hasTouch: viewport.mobile,
                    });
                    const page = await context.newPage();
                    try {
                        await openThemeStudio(page, viewport.mobile);
                        await selectThemeAndMode(page, theme, mode);
                        await page.getByRole('tab', { name: 'Advanced' }).click();
                        await page.getByLabel('Motion preference').selectOption('reduced');
                        await expect(page.locator('html')).toHaveAttribute('data-motion-resolved', 'reduced');
                        await page.getByRole('tab', { name: 'Typography', exact: true }).click();
                        await page.evaluate(() => {
                            let count = 0;
                            const record = (event: TransitionEvent) => {
                                if (event.propertyName === 'font-size') count++;
                            };
                            document.addEventListener('transitionrun', record, true);
                            (window as Window & { __finishReducedTypography?: () => number })
                                .__finishReducedTypography = () => {
                                    document.removeEventListener('transitionrun', record, true);
                                    return count;
                                };
                        });
                        let fontTransitions: number;
                        try {
                            await page.getByRole('slider', { name: /Base font size/ }).press('End');
                            await expect.poll(() => cssVariable(page, '--app-font-size-root')).toBe('24px');
                            await page.evaluate(() => new Promise<void>(resolve =>
                                requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
                            ));
                        } finally {
                            fontTransitions = await page.evaluate(() => {
                                const owner = window as Window & { __finishReducedTypography?: () => number };
                                const count = owner.__finishReducedTypography!();
                                delete owner.__finishReducedTypography;
                                return count;
                            });
                        }
                        expect(fontTransitions).toBe(0);
                        expect(await page.locator('html').evaluate(element => getComputedStyle(element).fontSize))
                            .toBe('24px');
                    } finally {
                        await context.close();
                    }
                });
            });
        }
    }
}

for (const initialTheme of ['blank', 'cyberpunk'] as const) {
    test(`theme icons survive hydration and switches from ${initialTheme}`, async ({ page }, info) => {
        await openResponsiveChat(page, initialTheme, 'light');
        const expected = {
            blank: { send: 'blank-solar:arrow-up-linear', toggle: 'blank-solar:panel-left-close-linear' },
            retro: { send: 'pixelarticons:arrow-up', toggle: 'pixelarticons:arrow-bar-left' },
            cyberpunk: { send: 'carbon:send-alt', toggle: 'carbon:side-panel-close' },
        };
        const expectIcons = async (theme: ThemeName) => {
            await expect(page.getByRole('button', { name: 'Send message', exact: true })
                .locator('.iconify')).toHaveClass(new RegExp(`i-${expected[theme].send}`));
            await expect(page.getByRole('button', { name: 'Collapse sidebar', exact: true })
                .locator('.iconify')).toHaveClass(new RegExp(`i-${expected[theme].toggle}`));
        };
        await expectIcons(initialTheme);
        await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
        // Wide screens list sections in the dashboard sidebar; narrow ones show the grid.
        await page.locator('#dashboard-sidebar, #dashboard-plugin-grid').getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('dialog', { name: 'Settings' })
            .getByRole('button', { name: /^Appearance/ }).click();
        const themeDialog = page.getByRole('dialog', { name: 'Appearance' });
        for (const theme of ['retro', 'cyberpunk', 'blank'] as const) {
            await selectThemeAndMode(page, theme, 'light');
            await themeDialog.getByRole('button', { name: 'Close dashboard', exact: true }).click();
            await expect(themeDialog).toBeHidden();
            await expectIcons(theme);
            await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
        }
        await selectThemeAndMode(page, 'cyberpunk', 'dark');
        await page.reload();
        await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'cyberpunk');
        await expectIcons('cyberpunk');
        await page.screenshot({ path: info.outputPath('cyberpunk-icons-after-reload.png') });
    });
}


for (const theme of ['retro', 'cyberpunk'] as const) {
    test(`${theme} theme icons work without an icon service`, async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.route('**/api/_nuxt_icon/**', route => route.abort());
        await page.route('**/api.iconify.design/**', route => route.abort());
        await openResponsiveChat(page, theme, 'light');
        for (const name of ['Send message', 'Collapse sidebar']) {
            const icon = page.getByRole('button', { name, exact: true }).locator('.iconify');
            await expect(icon).toBeVisible();
            await expect.poll(() => icon.evaluate(element => {
                const style = getComputedStyle(element);
                return style.maskImage !== 'none' || style.backgroundImage !== 'none' || Boolean(element.querySelector('svg'));
            })).toBe(true);
        }
    });
}

test('Retro documentation help fullscreen icons work without an icon service', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    // Static/offline builds cannot rely on either icon endpoint.
    await page.route('**/api/_nuxt_icon/material-symbols*', route => route.abort());
    await page.route('**/api/_nuxt_icon/or3-material*', route => route.abort());
    await page.route('**/api.iconify.design/**', route => route.abort());
    await openResponsiveChat(page, 'retro', 'light');
    await page.goto('/documentation/start/overview');
    await expect(async () => {
        if (!await page.getByRole('button', { name: 'Close help chat', exact: true }).isVisible()) {
            await page.getByRole('button', { name: 'Open help chat', exact: true }).click();
        }
        await expect(page.getByRole('button', { name: 'Close help chat', exact: true })).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 30_000 });
    const expectIcon = async (name: string) => {
        const icon = page.getByRole('button', { name, exact: true }).locator('.iconify');
        await expect(icon).toBeVisible();
        await expect.poll(() => icon.evaluate(element => {
            const style = getComputedStyle(element);
            return style.maskImage !== 'none' || style.backgroundImage !== 'none';
        })).toBe(true);
    };
    await expectIcon('Enter fullscreen');
    await page.getByRole('button', { name: 'Enter fullscreen', exact: true }).click();
    await expectIcon('Exit fullscreen');
});

// Primary production boundary for empty-state eligibility, appearance and actions.
for (const mode of modes) test('empty chat: Blank ' + mode + ' cards fit continuously resized panes', async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1920, height: 1000 });
    await openResponsiveChat(page, 'blank', mode);
    const panes = page.locator('.chat-container-root');
    const frames: unknown[] = [];
    const inspect = async (name: string, screenshot = false) => {
        await expectComposerFits(page);
        await expect.poll(() => panes.evaluateAll(elements => elements.flatMap((pane, paneIndex) => {
            const bounds = pane.getBoundingClientRect();
            const cards = [...pane.querySelectorAll<HTMLElement>('.chat-empty-action')];
            const composer = pane.querySelector('.chat-input-main')!.getBoundingClientRect();
            const wrapper = pane.querySelector('.chat-input-wrapper')!;
            // Card constraints are CSS pixels; rectangles include the app's zoom.
            const scale = bounds.width / pane.clientWidth;
            const violations: string[] = [];
            // Phones keep three square shortcuts in a row. The desktop grid keeps
            // its row until the cards would drop under their 130px minimum.
            const phone = innerWidth < 768;
            const home = pane.querySelector<HTMLElement>('.workspace-chat-home')!;
            const rows = !phone && home.clientWidth < 414;
            // Home scrolls above the composer when it cannot fit: short windows,
            // and wide phones whose square shortcuts grow with the width. Ordinary
            // sizes must show the shortcuts (its last row) without scrolling.
            const scroller = pane.querySelector<HTMLElement>('.home-mobile-scroll, .home-desktop-scroll');
            if (scroller) scroller.scrollTop = pane.clientHeight < 600 || phone && innerWidth > 440
                ? scroller.scrollHeight : 0;
            if (cards.length !== 3 || wrapper.scrollHeight > wrapper.clientHeight + 1) violations.push(`pane ${paneIndex}: card count or wrapper scroll`);
            cards.forEach((card, i) => {
                const r = card.getBoundingClientRect();
                const copy = card.querySelector('.chat-empty-action-copy')!.getBoundingClientRect();
                const previous = cards[i - 1]?.getBoundingClientRect();
                // Under 400px tall (a phone keyboard's height, without the
                // keyboard) a square shortcut can exceed the space left for
                // Home. Its label must still be fully visible and tappable.
                const visible = phone && innerHeight < 400 ? copy : r;
                if (!(r.height >= 44 * scale - 0.5 && r.left >= bounds.left && r.right <= bounds.right &&
                    visible.top >= bounds.top && visible.bottom <= composer.top - 6 * scale &&
                    copy.top >= r.top + 6 * scale && copy.bottom <= r.bottom - 6 * scale &&
                    copy.left >= r.left + 6 * scale && copy.right <= r.right - 6 * scale &&
                    (!rows || (r.height <= 110 * scale + 0.5 && (!previous ||
                        (Math.abs(r.x - previous.x) < 1 && r.y >= previous.bottom)))) &&
                    (rows || !previous ||
                        (Math.abs(r.y - previous.y) < 1 && r.x >= previous.right)))) {
                    violations.push(JSON.stringify({ paneIndex, i, rows, paneWidth: pane.clientWidth, paneHeight: pane.clientHeight, card: r.toJSON(), copy: copy.toJSON(), composer: composer.toJSON(), bounds: bounds.toJSON(), previous: previous?.toJSON() }));
                }
            });
            return violations;
        })), name + ': readable cards stay inside their pane, above the composer, without excess height or scrolling').toEqual([]);
        frames.push({ name, panes: await panes.evaluateAll(elements => elements.map(pane => ({
            width: pane.clientWidth, height: pane.clientHeight,
            cards: [...pane.querySelectorAll('.chat-empty-action')].map(card => card.getBoundingClientRect().toJSON()),
        }))) });
        if (screenshot) await captureChat(page, info, 'empty-pane-' + mode + '-' + name);
    };
    const draft = 'Keep my draft while resizing';
    await page.getByRole('textbox', { name: 'Message input' }).fill(draft);
    await page.getByRole('button', { name: 'New split', exact: true }).click();
    await expect(panes).toHaveCount(2);
    const handle = page.getByRole('separator', { name: 'Resize pane 1', exact: true });
    // Exercise the actual splitter on a wide window: viewport media queries
    // cannot stand in for the width of an individual chat pane.
    for (const width of [700, 280, 320, 350, 440, 500, 620, 780, 899, 900, 1000]) {
        const first = (await panes.first().boundingBox())!;
        const grip = (await handle.boundingBox())!;
        // The swap button occupies the middle of this same separator.
        await page.mouse.move(grip.x + grip.width / 2, grip.y + 40);
        await page.mouse.down();
        await page.mouse.move(first.x + width, grip.y + 40, { steps: 8 });
        await page.mouse.up();
        await expect.poll(async () => Math.abs((await panes.first().boundingBox())!.width - width)).toBeLessThan(3);
        await inspect('split-' + width, [280, 350, 700, 1000].includes(width));
    }
    for (const height of [705, 660, 645, 600, 480, 465, 464, 390, 320]) {
        await page.setViewportSize({ width: 1920, height });
        await inspect('short-split-' + height, [480, 320].includes(height));
    }
    await expect(panes.first().getByRole('textbox', { name: 'Message input' })).toHaveText(draft);
    // Close the split so phone checks don't depend on which pane the mobile
    // tab switcher currently displays.
    await page.getByRole('button', { name: 'Close split', exact: true }).click();
    await expect(panes).toHaveCount(1);
    for (const viewport of [
        { width: 1140, height: 900 }, { width: 1024, height: 768 },
        { width: 820, height: 1180 }, { width: 768, height: 1024 },
        { width: 767, height: 1024 }, { width: 620, height: 800 },
        { width: 440, height: 900 }, { width: 390, height: 844 },
        { width: 320, height: 568 }, { width: 390, height: 480 },
        { width: 390, height: 320 }, { width: 844, height: 390 },
    ]) {
        await page.setViewportSize(viewport);
        await inspect(viewport.width + 'x' + viewport.height, true);
    }
    await info.attach('empty-pane-geometry-' + mode, { body: JSON.stringify(frames, null, 2), contentType: 'application/json' });
});

for (const mode of modes) test('empty chat: Blank ' + mode + ' artwork, focus, and responsive controls', async ({ page }, info) => {
    const assets: string[] = [];
    page.on('request', request => { if (/bird-on-cloud|blank-chat-(?:background|bg)/.test(request.url())) assets.push(request.url()); });
    await openResponsiveChat(page, 'blank', mode);
    const state = page.locator('.chat-empty-state');
    await expect(state).toBeVisible();
    await expect(state.getByRole('heading')).toHaveCount(0);
    await expect(state.locator('.chat-empty-description')).toHaveCount(0);
    await expect(state.locator('[data-empty-chat-action]')).toHaveCount(3);
    expect(await state.locator('[data-empty-chat-action]').evaluateAll(elements => elements.map(element => element.getAttribute('data-empty-chat-action'))))
        .toEqual(['start-chat', 'start-project', 'create-document']);
    await expect(state.locator('.chat-empty-hero:visible')).toHaveAttribute('src', mode === 'dark' ? '/bird-on-cloud-dark.webp' : '/bird-on-cloud.webp');
    await expect(page.locator('.chat-empty-background-image:visible')).toHaveAttribute('src', mode === 'dark' ? '/blank-chat-bg-dark.webp' : '/blank-chat-background.webp');
    const input = page.getByRole('textbox', { name: 'Message input' });
    const draft = 'Keep my unsent ' + mode + ' draft';
    await input.fill(draft);
    const tabs = await page.getByRole('tab').count();
    await state.getByRole('button', { name: 'Start a chat', exact: true }).click();
    await expect(input).toBeFocused(); await expect(input).toHaveText(draft);
    expect(await page.getByRole('tab').count()).toBe(tabs);
    await captureChat(page, info, 'empty-chat-' + mode + '-desktop');
    const desktopViewport = page.viewportSize()!;
    const desktopFrame = await state.boundingBox();
    for (const viewport of [
        { width: 390, height: 844 },
        { width: 390, height: 697 },
        { width: 430, height: 932 },
        { width: 320, height: 568 },
        { width: 844, height: 390 },
        { width: 390, height: 320 },
    ]) {
        await page.setViewportSize(viewport); await expectComposerFits(page);
        // On phones the start actions make way while the composer is focused.
        // Check that, then leave the composer to lay out the actions themselves.
        if (await input.evaluate(el => el.contains(document.activeElement))) {
            await expect(state.getByRole('button', { name: 'Start a chat', exact: true })).toBeHidden();
            await input.blur();
        }
        await expect(state.locator('[data-empty-chat-action]:visible')).toHaveCount(3);
        const home = page.locator('.home-mobile-scroll:visible, .home-desktop-scroll:visible');
        await home.evaluate(el => { el.scrollTop = 0; });
        if (viewport.width <= 440 && viewport.height >= 568) {
            await expect(state.locator('.chat-empty-hero:visible')).toBeInViewport({ ratio: 1 });
        }
        // Only short windows may need Home scrolled to reach the shortcuts.
        if (viewport.height < 600) await home.evaluate(el => { el.scrollTop = el.scrollHeight; });
        for (const button of await state.getByRole('button').all()) {
            // At keyboard-like heights the square can exceed Home's space;
            // its label must still be completely visible.
            const target = viewport.width <= 440 && viewport.height < 400
                ? button.locator('.chat-empty-action-copy') : button;
            await expect(target, `${viewport.width}x${viewport.height}`).toBeInViewport({ ratio: 1 });
        }
        if (viewport.width <= 440 && viewport.height >= 568) {
            // Phones show three square shortcuts with short labels; the
            // descriptions stay available to assistive technology only.
            for (const description of await state.locator('.chat-empty-action-description').all()) await expect(description).toBeHidden();
            await expect(state.locator('.chat-empty-action-chevron:visible')).toHaveCount(0);
            for (const button of await state.locator('[data-empty-chat-action]').all()) {
                await expect(button).toHaveAttribute('aria-description', /\S/);
            }
            const rows = await state.locator('[data-empty-chat-action]').evaluateAll(elements => elements.map(element => {
                const r = element.getBoundingClientRect();
                const copy = element.querySelector('.chat-empty-action-copy')!.getBoundingClientRect();
                return { y: r.y, x: r.x, right: r.right, width: r.width, height: r.height,
                    containsCopy: copy.width > 0 && copy.top >= r.top && copy.bottom <= r.bottom &&
                        copy.left >= r.left && copy.right <= r.right };
            }));
            expect(rows.every(row => row.containsCopy), 'Every mobile shortcut contains its complete label').toBe(true);
            expect(rows.every((row, i) => row.height >= 44 && (i === 0 ||
                (Math.abs(row.y - rows[0]!.y) < 1 && row.x >= rows[i - 1]!.right)))).toBe(true);
        }
        await expect(input).toHaveText(draft);
        await captureChat(page, info, 'empty-chat-' + mode + '-' + viewport.width + 'x' + viewport.height);
    }
    await page.setViewportSize(desktopViewport);
    await expect(state.locator('.chat-empty-action-chevron:visible')).toHaveCount(0);
    await expect.poll(async () => {
        const restored = await state.boundingBox();
        return Boolean(restored && desktopFrame && ['x', 'y', 'width', 'height'].every(key => Math.abs(restored[key as keyof typeof restored] - desktopFrame[key as keyof typeof desktopFrame]) < 1));
    }).toBe(true);
    await writeFile(info.outputPath('empty-chat-assets.json'), JSON.stringify(assets));
    await info.attach('empty-chat-assets', { body: JSON.stringify(assets), contentType: 'application/json' });
    expect(assets.length).toBeGreaterThan(0);
    expect(assets.every(url => mode === 'dark' ? /-dark(?:-\d+)?\.(?:webp|avif)/.test(url) : !/-dark(?:-\d+)?\.(?:webp|avif)/.test(url))).toBe(true);
});

test('empty chat: creation keeps the original draft and persists new resources', async ({ page }, info) => {
    await openResponsiveChat(page, 'blank', 'light');
    const state = page.locator('.chat-empty-state');
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('Retain this draft while creating resources');
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add attachments', exact: true }).click();
    await (await chooser).setFiles({ name: 'draft.png', mimeType: 'image/png', buffer: draftPng });
    await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toHaveCount(1);
    await state.getByRole('button', { name: 'Start a chat', exact: true }).click();
    await expect(input).toBeFocused();
    await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toHaveCount(1);
    await state.getByRole('button', { name: 'Start a project', exact: true }).click();
    let dialog = page.getByRole('dialog', { name: 'Start a project', exact: true });
    await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('Empty state project');
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(input).toHaveText('Retain this draft while creating resources');
    await state.getByRole('button', { name: 'Create a document', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Create a document', exact: true })).toHaveCount(0);
    const documentTitle = page.getByRole('textbox', { name: 'Document title', exact: true });
    await expect(documentTitle).toBeFocused();
    await expect(documentTitle).toHaveAttribute('placeholder', 'Untitled');
    await documentTitle.fill('Empty state document');
    await expect(page.getByRole('tab', { name: 'Empty state document', exact: true })).toBeVisible();
    await page.getByRole('tab', { name: /^New chat(?: 1)?$/ }).click();
    await expect(input).toHaveText('Retain this draft while creating resources');
    await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toHaveCount(1);
    await page.reload(); await expect(input).toHaveText('Retain this draft while creating resources');
    await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toHaveCount(1);
    await expect(page.getByRole('tab', { name: 'Empty state document', exact: true })).toBeVisible();
    await captureChat(page, info, 'empty-chat-created-resources-draft');
});

for (const installedAvailable of [true, false]) test(
    installedAvailable ? 'empty chat: missing responsive artwork falls back to the installed copies'
        : 'empty chat: missing decoration keeps actions usable',
    async ({ page }, info) => {
        // The smallest WebP copies are precached with the app; every other
        // variant and the full originals are optional.
        const installed = /\/chat-artwork\/(?:bird-on-cloud-480|blank-chat-background-768)\.webp$/;
        await page.route('**/chat-artwork/**', route => installedAvailable && installed.test(route.request().url())
            ? route.continue() : route.abort());
        await page.route('**/bird-on-cloud.webp', route => route.abort());
        await openResponsiveChat(page, 'blank', 'light');
        await expect(page.locator('.chat-empty-state').getByRole('button', { name: 'Start a chat', exact: true })).toBeVisible();
        const hero = page.locator('.chat-empty-hero:visible');
        if (installedAvailable) {
            await expect(hero).toBeVisible();
            await expect.poll(() => hero.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(480);
            expect(await hero.evaluate(image => new URL((image as HTMLImageElement).currentSrc).pathname))
                .toBe('/chat-artwork/bird-on-cloud-480.webp');
            const background = page.locator('.chat-empty-background-image:visible');
            await expect.poll(() => background.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(768);
        } else await expect(hero).toHaveCount(0);
        await captureChat(page, info, installedAvailable ? 'empty-chat-installed-fallback' : 'empty-chat-missing-hero');
    },
);

for (const theme of ['retro', 'cyberpunk'] as const) test('empty chat: ' + theme + ' remains opted out', async ({ page }) => {
    const assets: string[] = [];
    page.on('request', request => { if (/bird-on-cloud|blank-chat-(?:background|bg)/.test(request.url())) assets.push(request.url()); });
    await openResponsiveChat(page, theme, 'dark');
    await expect(page.locator('.chat-empty-state')).toHaveCount(0);
    await expectComposerFits(page);
    expect(assets).toEqual([]);
});

for (const theme of chatThemes) test(theme + ' split indicator follows streaming, unread and pane focus', async ({ page }, info) => {
    let finish!: () => void;
    const reply = new Promise<void>(resolve => { finish = resolve; });
    await page.route('**/api/__or3-e2e/chat/completions', async route => {
        await reply;
        await route.fulfill({
            contentType: 'text/event-stream',
            body: 'data: {"choices":[{"delta":{"content":"Split reply"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
        });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    const carbon = theme === 'carbon';
    await openResponsiveChat(page, theme, theme === 'cyberpunk' || theme === 'liquid-glass' ? 'dark' : 'light');
    await page.goto('/__or3-chat-journey-test?workspace=1');
    await expect(page.getByTestId('production-chat-journey')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message input' }).first()).toBeVisible();
    await page.goto('/chat');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const first = page.locator('.workspace-tab').first();
    const status = first.locator('.workspace-tab-status');
    // Theme zoom can make computed CSS widths fractional.
    const size = () => status.evaluate((el: HTMLElement) => [el.offsetWidth, el.offsetHeight]);
    const idleDash = (tab: Locator) => tab.evaluate(el => getComputedStyle(el, '::before').content);
    const captureStrip = async (name: string) => {
        const path = info.outputPath(name + '.png');
        await page.locator('.workspace-tab-bar').screenshot({ path });
        await info.attach(name, { path, contentType: 'image/png' });
    };
    try {
        await page.getByRole('textbox', { name: 'Message input' }).fill('Check the split view');
        await page.getByRole('button', { name: 'Send message', exact: true }).click();
        await expect(status).toHaveClass(/is-streaming/);
        await expect.poll(size).toEqual([7, 7]);
        await page.getByRole('button', { name: 'New split', exact: true }).click();
        await expect(first).toHaveAttribute('aria-selected', 'false');
        await expect.poll(size).toEqual(carbon ? [7, 7] : [21, 2]);
        if (carbon) {
            await expect(first).toHaveCSS('box-shadow', /inset/);
        } else {
            expect(await first.evaluate(el => parseFloat(getComputedStyle(el).paddingRight))).toBeCloseTo(30, 1);
        }
        await expect.poll(() => status.evaluate(el => getComputedStyle(el, '::after').animationName))
            .toBe(carbon ? 'none' : 'or3-split-stream');
        await captureStrip('split-streaming');
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await expect.poll(() => status.evaluate(el => getComputedStyle(el, '::after').animationName))
            .toBe('none');
    } finally {
        finish();
    }
    await expect(status).toHaveClass(/is-unread/);
    await expect.poll(size).toEqual(carbon ? [7, 7] : [21, 3]);
    await captureStrip('split-unread');
    await page.emulateMedia({ forcedColors: 'active' });
    await expect.poll(size).toEqual([7, 7]);
    await expect(first).toHaveCSS('text-decoration-line', 'underline');
    await page.emulateMedia({ forcedColors: 'none' });
    await first.click();
    await expect(status).toHaveCount(0);
    await expect.poll(() => idleDash(first)).toBe('none');
    await expect.poll(() => idleDash(page.locator('.workspace-tab').nth(1))).toBe(carbon ? 'none' : '""');
    await captureStrip('split-idle');
});

test('empty chat: split pane actions target the clicked pane and cancel preserves drafts', async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openResponsiveChat(page, 'blank', 'light');
    await page.getByRole('textbox', { name: 'Message input' }).fill('First split draft');
    await page.getByRole('button', { name: 'New split', exact: true }).click();
    const panes = page.locator('.chat-container-root');
    await expect(panes).toHaveCount(2);
    await panes.nth(1).getByRole('textbox', { name: 'Message input' }).fill('Second split draft');
    // The first pane is deliberately inactive when its action is clicked.
    await panes.nth(0).getByRole('button', { name: 'Start a project', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Start a project', exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(panes.nth(0).getByRole('textbox', { name: 'Message input' })).toHaveText('First split draft');
    await expect(panes.nth(1).getByRole('textbox', { name: 'Message input' })).toHaveText('Second split draft');
    await captureChat(page, info, 'empty-chat-independent-splits');
});


test('empty chat: theme changes and the first send preserve composer ownership', async ({ page }, info) => {
    await page.route('**/api/__or3-e2e/chat/completions', route => route.fulfill({
        contentType: 'text/event-stream',
        body: `data: ${JSON.stringify({ choices: [{ delta: { content: 'Synthetic reply' }, finish_reason: null }] })}\n\ndata: [DONE]\n\n`,
    }));
    await openResponsiveChat(page, 'blank', 'light');
    await page.goto('/__or3-chat-journey-test?workspace=1');
    await expect(page.getByTestId('production-chat-journey')).toBeVisible();
    await expect(page.locator('.chat-empty-state')).toBeVisible();
    await page.goto('/chat');
    await expect(page.locator('.chat-empty-state')).toBeVisible();
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('First message from the illustrated pane');
    await page.getByRole('button', { name: 'Switch to dark mode', exact: true }).click();
    await expect(page.locator('.chat-empty-hero:visible')).toHaveAttribute('src', '/bird-on-cloud-dark.webp');
    await expect(input).toHaveText('First message from the illustrated pane');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect(page.locator('.cm-text-user').getByText('First message from the illustrated pane', { exact: true })).toBeVisible();
    await expect(page.getByText('Synthetic reply', { exact: true })).toBeVisible();
    await expect(page.locator('.chat-empty-state')).toHaveCount(0);
    await expect(page.locator('.chat-empty-background')).toHaveCount(0);
    await expect(input).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/chat\/[^/?]+/);
    await page.reload();
    await expect(page.locator('.cm-text-user').getByText('First message from the illustrated pane', { exact: true })).toBeVisible();
    await expect(page.locator('.chat-empty-state')).toHaveCount(0);
    await captureChat(page, info, 'empty-chat-first-send');
});


test('a focused mobile Send touch shows the first message before admission and submits once', async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openResponsiveChat(page, 'blank', 'light');
    await page.goto('/__or3-chat-journey-test?workspace=1&turns=1');
    await expect(page.locator('.chat-empty-state')).toBeVisible();
    const requestCount = () => page.evaluate(() =>
        JSON.parse(localStorage.getItem('or3:e2e:turn-requests') ?? '[]').length as number);
    const input = page.getByRole('textbox', { name: 'Message input' });
    const send = page.getByRole('button', { name: 'Send message', exact: true });
    const tap = (moved: boolean) => send.evaluate((button, moved) => {
        const dispatch = (type: string, x: number) => {
            const touch = { identifier: 1, clientX: x, clientY: 220, target: button };
            const list = Object.assign([touch], { item: (index: number) => index === 0 ? touch : null });
            const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
                touches: type === 'touchend' ? [] : list, changedTouches: list,
            });
            button.dispatchEvent(event);
            return event.defaultPrevented;
        };
        dispatch('touchstart', 100);
        if (moved) dispatch('touchmove', 145);
        // Reproduce a touch release with no subsequent click on the Send button.
        return dispatch('touchend', moved ? 145 : 100);
    }, moved);
    const firstMessage = page.locator('.cm-text-user').getByText('journey:admission-stop', { exact: true });
    const firstRow = page.locator('[data-msg-id]').filter({ has: firstMessage });
    await input.fill('journey:admission-stop');
    await expect(input).toBeFocused();
    await expect(send).toBeEnabled();
    expect(await tap(true)).toBe(false);
    await expect(firstMessage).toBeHidden();
    expect(await tap(false)).toBe(true);
    await expect(firstMessage).toBeVisible();
    expect(await requestCount()).toBe(0);
    const previewId = await firstRow.getAttribute('data-msg-id');
    expect(previewId).toBeTruthy();
    await expect(firstRow.getByRole('button', { name: 'Retry message' })).toBeHidden();
    await expect(page.getByText('Reply to journey:admission-stop', { exact: true })).toBeVisible();
    await expect(firstRow).toHaveAttribute('data-msg-id', previewId!);
    await expect(firstRow.getByRole('button', { name: 'Retry message' })).toBeHidden();
    expect(await requestCount()).toBe(1);

    await input.fill('Follow-up mobile touch send');
    expect(await tap(false)).toBe(true);
    await expect(page.locator('.cm-text-user').getByText('Follow-up mobile touch send', { exact: true })).toBeVisible();
    await expect(page.getByText('Reply to Follow-up mobile touch send', { exact: true })).toBeVisible();
    expect(await requestCount()).toBe(2);
    await info.attach('mobile-send', {
        contentType: 'application/json',
        body: JSON.stringify({ previewId, savedId: await firstRow.getAttribute('data-msg-id'), requests: await requestCount() }),
    });
});


test('saved themes restore their base theme and both color modes after reload', async ({ page }, info) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    await openResponsiveChat(page, 'blank', 'light');
    await openThemeStudio(page, false);
    const settings = page.getByRole('dialog', { name: 'Appearance', exact: true });
    const root = page.locator('html');
    const colorsTab = settings.getByRole('tab', { name: 'Colors', exact: true });
    const themeTab = settings.getByRole('tab', { name: 'Theme', exact: true });
    const customColors = settings.getByRole('checkbox', { name: 'Custom colors' });
    const accent = settings.getByRole('textbox', { name: 'Primary accent hex color' });

    async function save(name: string) {
        await themeTab.click();
        const section = settings.getByRole('region', { name: 'Saved themes', exact: true });
        await section.getByRole('button', { name: 'Save current theme' }).click();
        await section.getByRole('textbox', { name: 'Theme name' }).fill(name);
        await section.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(card(name)).toHaveAttribute('aria-pressed', 'true');
    }

    function card(name: string) {
        return settings.getByRole('button', { name: `Apply ${name}`, exact: true });
    }

    async function apply(name: string) {
        await themeTab.click();
        await card(name).click();
        await expect(card(name)).toHaveAttribute('aria-pressed', 'true');
    }

    await selectThemeAndMode(page, 'retro', 'light');
    await save('Original Retro');
    await selectThemeAndMode(page, 'blank', 'light');
    await colorsTab.click();
    await settings.getByText('Custom colors', { exact: true }).click();
    await accent.fill('#2165ad');
    await expect(root).toHaveCSS('--md-primary', '#2165ad');
    await selectThemeAndMode(page, 'blank', 'dark');
    await colorsTab.click();
    await settings.getByText('Custom colors', { exact: true }).click();
    await accent.fill('#bf6924');
    await expect(root).toHaveCSS('--md-primary', '#bf6924');
    await save('Custom Blank');

    await apply('Original Retro');
    await expect(root).toHaveAttribute('data-theme', 'retro');
    await expect(root).toHaveClass(/\bdark\b/);
    await colorsTab.click();
    await expect(customColors).not.toBeChecked();

    await openThemeStudio(page, false);
    await apply('Custom Blank');
    await expect(root).toHaveAttribute('data-theme', 'blank');
    await expect(root).toHaveCSS('--md-primary', '#2165ad');
    await settings.getByRole('button', { name: 'Dark', exact: true }).click();
    await expect(root).toHaveCSS('--md-primary', '#bf6924');

    // Delete is immediate and can be undone from the inline notice.
    await themeTab.click();
    await settings.getByRole('button', { name: 'More actions for Original Retro' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await expect(card('Original Retro')).toHaveCount(0);
    await settings.getByRole('button', { name: 'Undo' }).click();
    await expect(card('Original Retro')).toBeVisible();
    await expect(card('Custom Blank')).toHaveAttribute('aria-pressed', 'true');
    await captureChat(page, info, 'saved-themes-dark');
    await selectThemeAndMode(page, 'blank', 'light');
    await expect(card('Custom Blank')).toHaveAttribute('aria-pressed', 'true');
    await settings.getByRole('button', { name: 'Save current theme' }).click();
    await captureChat(page, info, 'saved-themes-light-save-form');
    await page.setViewportSize({ width: 390, height: 844 });
    await captureChat(page, info, 'saved-themes-mobile');
});

// Theme studio must recolor both the modal frame and its internal dividers.
for (const mode of modes) test('blank modal border follows custom colors in ' + mode + ' mode', async ({ page }, info) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openResponsiveChat(page, 'blank', mode);
    await openThemeStudio(page, false);
    await selectThemeAndMode(page, 'blank', mode);
    await page.getByRole('tab', { name: 'Colors', exact: true }).click();
    await page.getByText('Custom colors', { exact: true }).click();
    await expect(page.getByRole('checkbox', { name: 'Custom colors' })).toBeChecked();
    await page.getByRole('combobox', { name: 'Color token' }).click();
    await page.getByRole('option', { name: 'Borders & dividers', exact: true }).click();
    await page.getByRole('textbox', { name: 'Borders & dividers hex color', exact: true }).fill('#FF7171');
    const settings = page.getByRole('dialog', { name: 'Appearance', exact: true });
    await expect(settings.locator('[data-slot="header"]').first()).toHaveCSS('border-bottom-color', 'rgb(255, 113, 113)');
    for (const side of ['top', 'right', 'bottom', 'left']) {
        await expect(settings).toHaveCSS('border-' + side + '-color', 'rgb(255, 113, 113)');
    }
    await captureChat(page, info, 'blank-custom-modal-border-' + mode);
    await settings.getByRole('button', { name: 'Close dashboard', exact: true }).click();
    await page.getByRole('button', { name: 'Create a project', exact: true }).first().click();
    await expect(page.getByRole('dialog', { name: 'New Project', exact: true })).toHaveCSS('border-top-color', 'rgb(255, 113, 113)');
});

test('theme palette preserves exact typed colors while the picker remains interactive', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openResponsiveChat(page, 'blank', 'light');
    await openThemeStudio(page, false);
    await selectThemeAndMode(page, 'blank', 'light');
    const settings = page.getByRole('dialog', { name: 'Appearance', exact: true });
    await settings.getByRole('tab', { name: 'Colors', exact: true }).click();
    await settings.getByText('Custom colors', { exact: true }).click();
    await expect(settings.getByRole('checkbox', { name: 'Custom colors' })).toBeChecked();
    const hex = settings.getByRole('textbox', { name: 'Primary accent hex color' });
    await hex.fill('#3478f6');
    await page.waitForTimeout(300);
    await expect(hex).toHaveValue('#3478f6');
    await expect(settings.getByRole('spinbutton', { name: 'Primary accent R' })).toHaveValue('52');
    const picker = settings.locator('.palette-editor-picker [data-slot="selector"]');
    await picker.click({ position: { x: 80, y: 80 } });
    await expect(hex).not.toHaveValue('#3478f6');
    const picked = await hex.inputValue();
    await settings.getByRole('tab', { name: 'Typography', exact: true }).click();
    await settings.getByRole('tab', { name: 'Colors', exact: true }).click();
    await expect(hex).toHaveValue(picked);
    const token = settings.getByRole('combobox', { name: 'Color token' });
    await settings.getByRole('button', { name: 'Show advanced colors' }).click();
    await token.click();
    await page.getByRole('option', { name: 'Surface container', exact: true }).click();
    const container = settings.getByRole('textbox', { name: 'Surface container hex color' });
    const original = await container.inputValue();
    await token.click();
    await page.getByRole('option', { name: 'Panel background', exact: true }).click();
    await settings.getByRole('textbox', { name: 'Panel background hex color' }).fill('#c0ffee');
    await token.click();
    await page.getByRole('option', { name: 'Surface container', exact: true }).click();
    await expect(container).toHaveValue(original);
});

test('theme color preview keeps the sample rename dialog open during color edits', async ({ page }, info) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    await openResponsiveChat(page, 'blank', 'light');
    await page.getByTestId('sidebar-inner').getByRole('button', { name: 'Create a document', exact: true }).click();
    const editorToolbar = page.locator('.document-editor-root .editor-toolbar');
    await expect(editorToolbar).toBeVisible();
    await expect(page).toHaveURL(/\/docs\/.+/);
    await openThemeStudio(page, false, new URL(page.url()).pathname);
    await selectThemeAndMode(page, 'blank', 'light');
    const settings = page.getByRole('dialog', { name: 'Appearance', exact: true });
    await settings.getByRole('tab', { name: 'Colors', exact: true }).click();
    await settings.getByText('Custom colors', { exact: true }).click();

    const preview = settings.getByRole('region', { name: 'Live preview' });
    const frame = preview.locator('.preview-frame');
    const tokenSelect = settings.getByRole('combobox', { name: 'Color token' });
    await expect(preview.getByText('What should I pack?')).toBeVisible();
    await tokenSelect.click();
    await page.getByRole('option', { name: 'Hover surface', exact: true }).click();
    await settings.getByRole('textbox', { name: 'Hover surface hex color' }).fill('#426482');
    await expect(preview.getByText('What should I pack?')).toHaveCSS('background-color', 'rgb(66, 100, 130)');
    await expect(frame).toBeInViewport({ ratio: 0.99 });
    const frameBounds = (await frame.boundingBox())!;
    const editorBounds = (await tokenSelect.boundingBox())!;
    expect(Math.abs(frameBounds.width - frameBounds.height)).toBeLessThan(1);
    expect(frameBounds.x).toBeGreaterThan(editorBounds.x + editorBounds.width);
    await preview.getByRole('button', { name: 'Packing list', exact: true }).click();
    await expect(preview.getByRole('heading', { name: 'Packing list' })).toBeVisible();
    const previewToolbar = preview.locator('.preview-toolbar');
    const initialToolbarColor = await editorToolbar.evaluate((element) => getComputedStyle(element).backgroundColor);

    const actions = preview.getByRole('button', { name: 'Actions for Packing list' });
    await actions.press('Enter');
    const renameAction = page.getByRole('button', { name: 'Rename', exact: true });
    await expect(renameAction).toBeInViewport({ ratio: 1 });
    const actionBounds = (await actions.boundingBox())!;
    const renameBounds = (await renameAction.boundingBox())!;
    expect(Math.abs(renameBounds.y - actionBounds.y)).toBeLessThan(16);
    expect(Math.abs(renameBounds.x - (actionBounds.x + actionBounds.width))).toBeLessThan(19);
    await captureChat(page, info, 'theme-color-preview-menu');
    await renameAction.press('Enter');
    const dialog = preview.getByRole('dialog', { name: 'Rename document' });
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
    await expect(dialog).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    const title = dialog.getByRole('textbox', { name: 'Document title' });
    await expect(title).toBeFocused();
    await title.fill('Weekend packing list');

    const tokenBounds = (await tokenSelect.boundingBox())!;
    await tokenSelect.click();
    const colorOptions = page.getByRole('listbox');
    await expect(colorOptions).toBeInViewport();
    await expect(colorOptions.getByRole('option', { name: 'Hover surface', exact: true }).locator('.color-token-swatch'))
        .toHaveCSS('background-color', 'rgb(66, 100, 130)');
    await expect(colorOptions.getByRole('option', { name: 'App background', exact: true }).locator('.color-token-swatch'))
        .toHaveCSS('background-color', 'rgb(255, 255, 255)');
    const optionsBounds = (await colorOptions.boundingBox())!;
    expect(Math.abs(optionsBounds.y - (tokenBounds.y + tokenBounds.height))).toBeLessThan(12);
    expect(Math.abs(optionsBounds.x - tokenBounds.x)).toBeLessThan(12);
    expect(Math.abs(optionsBounds.width - tokenBounds.width)).toBeLessThan(2);
    await captureChat(page, info, 'theme-color-preview-token-dropdown');
    await colorOptions.getByRole('option', { name: 'App background', exact: true }).click();
    await settings.getByRole('textbox', { name: 'App background hex color' }).fill('#FFF6E8');
    const updatedToolbarColor = () => editorToolbar.evaluate((element) => getComputedStyle(element).backgroundColor);
    await expect.poll(updatedToolbarColor).not.toBe(initialToolbarColor);
    await expect(previewToolbar).toHaveCSS('background-color', await updatedToolbarColor());
    await expect(dialog).toHaveCSS('background-color', 'rgb(255, 246, 232)');
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expect(title).toHaveValue('Weekend packing list');
    await captureChat(page, info, 'theme-color-preview-rename');
    await tokenSelect.click();
    await page.getByRole('option', { name: 'Menu & dialog background', exact: true }).click();
    await settings.getByRole('textbox', { name: 'Menu & dialog background hex color' }).fill('#ede4ff');
    await expect(dialog).toHaveCSS('background-color', 'rgb(237, 228, 255)');
    await expect(frame).toHaveCSS('background-color', 'rgb(255, 246, 232)');

    await settings.getByRole('button', { name: 'Show advanced colors' }).click();
    await tokenSelect.click();
    await page.getByRole('option', { name: 'Dialog backdrop', exact: true }).click();
    const opacity = settings.getByRole('slider', { name: 'Backdrop opacity' });
    await opacity.press('End');
    await settings.getByRole('textbox', { name: 'Dialog backdrop hex color' }).fill('#345678');
    await opacity.press('ArrowLeft');
    await expect(preview.locator('.preview-scrim')).toHaveCSS('background-color', 'rgba(52, 86, 120, 0.99)');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(preview.getByRole('button', { name: 'Actions for Weekend packing list' })).toBeFocused();
    await expect(preview.getByRole('heading', { name: 'Weekend packing list' })).toBeVisible();

    await page.setViewportSize({ width: 390, height: 780 });
    await tokenSelect.click();
    const primaryAccentOption = colorOptions.getByRole('option', { name: 'Primary accent', exact: true });
    await primaryAccentOption.click();
    const triggerSwatch = (await tokenSelect.locator('.color-token-swatch').boundingBox())!;
    const triggerLabel = (await tokenSelect.locator('[data-slot="value"]').boundingBox())!;
    await tokenSelect.click();
    await expect(primaryAccentOption).toBeInViewport({ ratio: 1 });
    for (const name of ['Primary accent', 'Accent fill']) {
        const option = colorOptions.getByRole('option', { name, exact: true });
        const swatch = (await option.locator('.color-token-swatch').boundingBox())!;
        const label = (await option.locator('[data-slot="itemLabel"]').boundingBox())!;
        expect(Math.abs(swatch.x - triggerSwatch.x)).toBeLessThan(2);
        expect(Math.abs(label.x - triggerLabel.x)).toBeLessThan(2);
        expect(Math.abs(swatch.y + swatch.height / 2 - label.y - label.height / 2)).toBeLessThan(1);
    }
    await page.keyboard.press('Escape');
    await preview.getByRole('button', { name: 'Trip notes', exact: true }).click();
    await expect(preview.getByText('What should I pack?')).toBeVisible();
    await preview.getByRole('button', { name: 'Actions for Trip notes' }).click();
    await expect(page.getByRole('dialog').filter({ has: renameAction }).last()).toHaveCSS('background-color', 'rgb(237, 228, 255)');
    await renameAction.click();
    const chatTitle = preview.getByRole('dialog', { name: 'Rename chat' }).getByRole('textbox', { name: 'Chat title' });
    await expect(chatTitle).toBeFocused();
    await chatTitle.press('Escape');
    await expect(chatTitle).toBeHidden();
    await expect(preview.getByRole('button', { name: 'Actions for Trip notes' })).toBeFocused();
});

test('Liquid Glass keeps tool controls inset and rejects invalid context edits', async ({ page }) => {
    await openResponsiveChat(page, 'liquid-glass', 'dark');
    await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
    await page.locator('#dashboard-sidebar, #dashboard-plugin-grid').getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: /^AI Settings/ }).click();
    await page.getByRole('button', { name: /Tool round limit/ }).click();
    const card = page.locator('.dashboard-list--form');
    await expect(card).toBeVisible();
    for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 800 });
        await expect.poll(() => card.evaluate(el => {
            const css = getComputedStyle(el);
            return Math.min(...[css.paddingLeft, css.paddingRight, css.paddingTop, css.paddingBottom].map(v => parseFloat(v)));
        })).toBeGreaterThanOrEqual(14);
        await expect(card.getByRole('button', { name: 'Save limit' })).toBeInViewport();
    }
    await page.getByRole('button', { name: 'Back to AI Settings' }).click();
    await page.getByRole('button', { name: /Context limit/ }).click();
    const input = page.getByLabel('Maximum context tokens');
    await input.fill('4096');
    await input.pressSequentially('abc');
    await expect(input).toHaveValue('4096');
    await input.fill('-1');
    await expect(input).toHaveValue('4096');
    await input.clear();
    await expect(input).toHaveValue('');
});
