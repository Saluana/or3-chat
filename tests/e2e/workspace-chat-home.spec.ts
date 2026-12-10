import { randomUUID } from 'node:crypto';
import { expect, test, type Page, type TestInfo } from '@playwright/test';

const configureButton = 'Customize start screen';
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message input', exact: true });

async function openFreshWorkspace(page: Page, info: TestInfo) {
    const origin = new URL(info.project.use.baseURL!).origin;
    const password = 'DisposableWorkspaceHome!123';
    const register = await page.request.post('/api/basic-auth/register', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' },
        data: { email: `home-ui-${randomUUID()}@example.test`, password, confirmPassword: password },
    });
    expect(register.ok(), await register.text()).toBe(true);
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await expect(composer(page)).toBeVisible({ timeout: 60_000 });
}

async function selectTheme(page: Page, theme: 'retro' | 'cyberpunk') {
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
        const editor = page.getByRole('dialog', { name: configureButton, exact: true });
        await page.getByRole('button', { name: configureButton, exact: true }).press('Enter');
        await expect(editor.getByRole('button', { name: 'Add row', exact: true })).toBeVisible();
        await editor.getByRole('button', { name: 'Close editor' }).click();
        await expect(themeHome).toHaveCount(0);

        await selectTheme(page, 'cyberpunk');
        await expect(page.getByRole('heading', { name: 'Custom theme welcome' })).toBeVisible();
        await expect(composer(page)).toBeVisible();
        await screenshot(page, info, '03-custom-theme');
        await page.getByRole('button', { name: configureButton, exact: true }).press('Enter');
        await expect(editor.getByRole('button', { name: 'Use editable layout' })).toBeVisible();
        await editor.getByRole('button', { name: 'Close editor' }).click();
        await expect(page.getByRole('heading', { name: 'Custom theme welcome' })).toBeVisible();
    });

    test('an owner places widgets by keyboard and publishes the same reading order to narrow chats', async ({ page }, info) => {
        await openFreshWorkspace(page, info);
        await page.getByRole('button', { name: configureButton, exact: true }).press('Enter');
        const editor = page.getByRole('dialog', { name: configureButton, exact: true });
        const announcements = editor.locator('[aria-live="polite"]');
        await editor.getByRole('button', { name: 'Clear layout', exact: true }).press('Enter');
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
        await search.pressSequentially('Heading');
        await picker.getByRole('button', { name: 'Heading', exact: true }).press('Enter');
        await expect(announcements).toHaveText('Added Welcome to row 1, column group 1.');
        const heading = 'Welcome to the workshop';
        await editor.getByRole('textbox', { name: 'Heading', exact: true }).fill(heading);
        await editor.getByRole('textbox', { name: 'Heading', exact: true }).press('Enter');
        await screenshot(page, info, '04-owner-editor');
        await addSecond.press('Enter');
        await picker.getByRole('button', { name: 'Text', exact: true }).press('Enter');
        await expect(announcements).toHaveText('Added Add your text here to row 1, column group 2.');
        const details = 'Bring your questions and draft ideas.';
        await editor.getByRole('textbox', { name: 'Text', exact: true }).fill(details);
        await editor.getByRole('button', { name: 'Move', exact: true }).press('Enter');
        const destination = editor.getByRole('combobox', { name: 'Destination row' });
        await expect(destination).toBeFocused();
        const column = editor.getByRole('combobox', { name: 'Column group', exact: true });
        await column.selectOption('0');
        await editor.getByRole('button', { name: 'Move widget here', exact: true }).press('Enter');
        await expect(announcements).toContainText(`Moved ${details} to row 1, column group 1`);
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
        await editor.getByRole('button', { name: 'Phone width', exact: true }).click();
        await expect(editor.getByRole('heading', { name: heading })).toBeVisible();
        await screenshot(page, info, '05-phone-preview');

        await editor.getByRole('button', { name: 'Publish', exact: true }).click();
        const confirmation = page.getByRole('dialog', { name: 'Publish start screen?' });
        await confirmation.getByRole('button', { name: 'Publish to workspace' }).click();
        await expect(page.getByText('Members see this on their next new chat.', { exact: true })).toBeVisible();
        const session = await (await page.request.get('/api/auth/session')).json();
        expect(session.workspaceHome.revision).toBe(2);
        await info.attach('published-layout.json', {
            contentType: 'application/json', body: JSON.stringify(session.workspaceHome.layout, null, 2),
        });

        await page.addInitScript(() => {
            const themeFlashes: string[] = [];
            Object.defineProperty(window, 'workspaceHomeThemeFlashes', { value: themeFlashes });
            const observer = new MutationObserver(() => {
                const theme = document.querySelector<HTMLElement>('.chat-empty-state');
                if (theme && theme.getClientRects().length) themeFlashes.push(theme.innerText);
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
});
