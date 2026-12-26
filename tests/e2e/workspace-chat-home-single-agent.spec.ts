import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { registerAccount } from './fixtures/workspace-chat-home-account';

test.skip(process.env.OR3_WORKSPACE_CHAT_HOME_E2E !== 'true', 'Run the disposable workspace cloud harness with --chat-home.');
test.use({ viewport: { width: 1280, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });
test.describe.configure({ timeout: 150_000 });

const placements = ['short', 'square', 'large'];
const layout = {
    version: 1,
    rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks: placements.map(id => ({
        id, kind: 'widget', pluginId: 'or3-agents', widgetId: 'single-agent',
    })) }] }],
    grid: [
        { id: 'short', x: 0, y: 0, w: 12, h: 1, fixed: true },
        { id: 'square', x: 0, y: 1, w: 4, h: 4, fixed: true },
        { id: 'large', x: 4, y: 1, w: 8, h: 6, fixed: true },
    ],
    compactColumns: 3,
    compactGrid: [
        { id: 'short', x: 0, y: 0, w: 4, h: 1, fixed: true },
        { id: 'square', x: 4, y: 0, w: 8, h: 1, fixed: true },
        { id: 'large', x: 0, y: 1, w: 12, h: 2, fixed: true },
    ],
};

async function checkFit(cards: Locator) {
    await expect.poll(() => cards.evaluateAll(items => items.map(card => {
        const image = card.querySelector('img')!;
        const tile = card.closest('.home-grid-tile')!;
        const bounds = tile.getBoundingClientRect();
        const bird = image.getBoundingClientRect();
        return image.naturalWidth > 0 && bird.height > 20 && bird.width > 20 &&
            image.naturalWidth === 11 * image.naturalHeight && getComputedStyle(image).objectFit === 'cover' &&
            Math.abs(bird.height - bird.width) < 1 && getComputedStyle(image).animationName === 'none' && getComputedStyle(image).borderRadius === '0px' &&
            bird.top >= bounds.top - 1 && bird.bottom <= bounds.bottom + 1 &&
            bird.left >= bounds.left - 1 && bird.right <= bounds.right + 1 &&
            [card, card.parentElement!, tile.querySelector('.tile-scroll')!].every(el =>
                el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1);
    }))).toEqual([true, true, true]);
    await expect(cards.locator('.harness-badge')).toHaveCount(0);
}

async function checkMotion(page: Page, bird: Locator) {
    await expect(bird).toBeInViewport();
    // Exercise the CSS fallback on a device without WebGL2.
    await page.evaluate(() => {
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...options: unknown[]) {
            if (type === 'webgl2') return null;
            return Reflect.apply(get, this, [type, ...options]);
        } as typeof get;
    });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect.poll(() => bird.evaluate(img => img.getAnimations().some(a => a.playState === 'running'))).toBe(true);
    // Scrub the actual CSS clock, avoiding a long random wait between glances.
    const poses = await bird.evaluate(img => {
        const animation = img.getAnimations().find(a => a.effect?.getTiming().iterations === Infinity)!;
        const { delay = 0, duration } = animation.effect!.getTiming();
        animation.pause();
        return [0, 11.5, 24, 30, 61, 70].map(percent => {
            animation.currentTime = delay + Number(duration) * (1 + percent / 100);
            return getComputedStyle(img).objectPosition.split(' ')[0];
        });
    });
    expect(poses).toEqual(['0%', '20%', '50%', '0%', '80%', '0%']);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(bird).toHaveCSS('animation-name', 'none');
    await expect(bird).toHaveCSS('object-position', '0% 50%');
}

async function openHome(page: Page, info: TestInfo) {
    await page.addLocatorHandler(page.getByRole('button', { name: 'Dismiss welcome', exact: true }), button => button.click());
    await page.goto('/chat?or3-agents=desktop', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => 'or3StandIns' in window);
    await page.locator('details[aria-label^="Stand-ins"] button').getByText('Turn on Agents', { exact: true })
        .evaluate((button: HTMLElement) => button.click());
    const cards = page.getByRole('region', { name: 'Single agent', exact: true });
    const shot = async (name: string) => {
        const path = info.outputPath(name + '.png');
        await page.screenshot({ path, animations: 'disabled', style: '[id^="nuxt-devtools"], nuxt-devtools-frame, details[aria-label^="Stand-ins"] { display: none !important; }' });
        await info.attach(name, { path, contentType: 'image/png' });
    };
    return { cards, shot };
}

function toolbarButton(page: Page, name: string) {
    // The phone toolbar is docked outside the editor region.
    return page.getByRole('toolbar', { name: 'Start screen editing' }).getByRole('button', { name, exact: true });
}

async function expectDeviceChoice(page: Page) {
    await expect(toolbarButton(page, 'Publish')).toHaveCount(0);
    await expect(toolbarButton(page, 'Done')).toBeEnabled();
    await expect(page.getByText('Agent saved on this device', { exact: true })).toBeInViewport();
}

test('Single agent finishes personal changes with Done and publishes new or resized tiles with confirmation', async ({ page }, info) => {
    const origin = new URL(info.project.use.baseURL!).origin;
    await registerAccount(page.request, origin);
    const errors: string[] = [];
    const writes: string[] = [];
    let publishes = 0;
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
        if (request.postData()) writes.push(request.postData()!);
        if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/workspaces/home') {
            publishes++;
        }
    });
    const { cards, shot } = await openHome(page, info);
    const customize = page.getByRole('button', { name: 'Customize start screen', exact: true });
    const editor = page.getByRole('region', { name: 'Customize start screen', exact: true });
    const card = editor.getByRole('region', { name: 'Single agent', exact: true });
    const button = (name: string) => editor.getByRole('button', { name, exact: true });
    const choose = async (name: string, change = false) => {
        const label = change ? 'Change agent' : 'Choose agent';
        const trigger = card.getByRole('button', { name: label, exact: true });
        await expect(trigger).toHaveText(label);
        if (change) await trigger.press('Enter');
        else await trigger.click();
        const picker = page.locator('.picker').filter({ hasText: 'No need to publish your choice.' });
        await picker.getByRole('button', { name, exact: true }).click();
        await expect(picker).toBeHidden();
        await expect(card.locator('.name')).toHaveText(name);
        await expect(card.locator('img.strip')).toHaveAttribute('src', name === 'Codex' ? /gpt-full-/ : /barry-full-/);
        await expect(card.getByRole('button')).toHaveText('Change agent');
    };

    const tile = editor.locator('.home-grid-tile').filter({ has: page.locator('.single') });
    const resize = async () => {
        await tile.locator('.tile-hit').click();
        const height = await tile.evaluate(el => el.clientHeight);
        await tile.locator('[data-edge="bottom"]').press('ArrowDown');
        await expect.poll(() => tile.evaluate(el => el.clientHeight)).toBeGreaterThan(height);
        await expect(button('Publish')).toBeEnabled();
        await expect(button('Done')).toHaveCount(0);
    };
    const publish = async (previous: number) => {
        await button('Publish').click();
        const dialog = page.getByRole('dialog', { name: 'Publish start screen?' });
        await expect(dialog).toBeVisible();
        expect(publishes).toBe(previous);
        await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
        await expect(editor).toHaveCount(0);
        expect(publishes).toBe(previous + 1);
    };

    await customize.click({ timeout: 60_000 });
    await button('Add widget').click();
    await page.getByRole('dialog', { name: 'Add widget', exact: true }).getByRole('button', { name: /^Single agent/ }).click();
    await choose('Hermes');
    await choose('Codex', true);
    await expect(button('Publish')).toBeEnabled();
    await shot('customize-changed');
    await resize();
    await button('Preview').click();
    await expect(card).toHaveText('Single agent');
    await expect(card.locator('button')).toHaveCount(0);
    await button('Edit').click();
    await expect(card.locator('.name')).toHaveText('Codex');
    await publish(0);
    await expect(cards.getByRole('button', { name: /^Codex/ })).toBeEnabled();
    await expect(cards.getByRole('button')).toHaveCount(1);
    const { session } = await (await page.request.get('/api/auth/session')).json();
    const saved = async () => (await page.request.get('/api/workspaces/home?workspaceId=' + session.workspace.id)).json();
    const published = await saved();
    const personal = /binding-|codex|hermes|garden|office mac|gpt-full|barry-full/i;
    expect(JSON.stringify(published.layout)).not.toMatch(personal);
    await customize.click();
    await expect(card.locator('.name')).toHaveText('Codex');
    await expect(button('Publish')).toBeDisabled();
    await choose('Hermes', true);
    await expectDeviceChoice(page);
    await shot('desktop-before-done');
    await toolbarButton(page, 'Done').click();
    await expect(editor).toHaveCount(0);
    await expect(cards.getByRole('button', { name: /^Hermes/ })).toBeEnabled();
    await expect(cards.getByRole('button')).toHaveCount(1);
    await expect(cards.locator('img.strip')).toHaveAttribute('src', /barry-full-/);
    expect((await saved()).revision).toBe(published.revision);
    expect(publishes).toBe(1);

    await customize.click();
    await expect(card.locator('.name')).toHaveText('Hermes');
    await expect(button('Publish')).toBeDisabled();
    await choose('Codex', true);
    await expectDeviceChoice(page);
    await resize();
    const tileId = await tile.getAttribute('data-block');
    await shot('desktop-resized-before-publish');
    await publish(1);
    await expect(cards.getByRole('button', { name: /^Codex/ })).toBeEnabled();
    await expect(cards.getByRole('button')).toHaveCount(1);
    const resized = await saved();
    expect(resized.revision).toBe(published.revision + 1);
    const height = (grid: { id: string; h: number }[]) => grid.find(item => item.id === tileId)!.h;
    expect(height(resized.layout.grid)).toBeGreaterThan(height(published.layout.grid));
    expect(JSON.stringify(resized.layout)).not.toMatch(personal);
    expect(writes.filter(body => personal.test(body))).toEqual([]);
    expect(errors).toEqual([]);
});

test('Single agent keeps each personal choice private and opens the latest chat', async ({ page }, info) => {
    const origin = new URL(info.project.use.baseURL!).origin;
    const errors: string[] = [];
    const writes: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
        if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/workspaces/home' ||
            request.postData() && /binding-|codex|hermes|garden/i.test(request.postData()!)) writes.push(request.url());
    });
    await registerAccount(page.request, origin);
    const { session } = await (await page.request.get('/api/auth/session')).json();
    const workspaceId = session.workspace.id;
    const saved = async () => (await page.request.get('/api/workspaces/home?workspaceId=' + workspaceId)).json();
    const response = await page.request.post('/api/workspaces/home', {
        headers: { origin, 'x-or3-cloud-intent': 'mutation' },
        data: { workspaceId, revision: (await saved()).revision, layout },
    });
    expect(response.ok(), await response.text()).toBe(true);

    const { cards, shot } = await openHome(page, info);
    const editor = page.getByRole('region', { name: 'Customize start screen', exact: true });
    const customize = page.getByRole('button', { name: 'Customize start screen', exact: true });
    const published = await saved();
    const tiles = editor.getByRole('region', { name: 'Single agent', exact: true });
    const pick = async (index: number, name: string, change = false) => {
        const card = tiles.nth(index);
        await card.getByRole('button', { name: change ? 'Change agent' : 'Choose agent', exact: true }).click();
        const choice = page.locator('.picker').getByRole('button', { name, exact: true });
        await expect(choice).toBeVisible();
        if (index === 0 && !change) await shot('01-picker');
        await choice.click();
        await expect(choice).toBeHidden();
        await expect(card.locator('.name')).toHaveText(name);
    };
    await expect(cards).toHaveText([/^Codex/, /^Codex/, /^Codex/], { timeout: 60_000 });
    await expect(cards.getByRole('button')).toHaveCount(3);
    await expect(cards.getByRole('button', { name: /Choose agent|Change agent/ })).toHaveCount(0);
    await customize.click();
    await pick(0, 'Codex');
    await pick(1, 'Hermes');
    await pick(2, 'Hermes');
    await pick(2, 'Codex', true);
    await checkFit(tiles);
    await expectDeviceChoice(page);
    await toolbarButton(page, 'Done').click();
    await expect(editor).toHaveCount(0);
    await expect(cards).toHaveText([/^Codex/, /^Hermes/, /^Codex/]);
    await checkFit(cards);
    await shot('02-desktop');
    await checkMotion(page, cards.nth(1).locator('img.strip'));

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(cards).toHaveText([/^Codex/, /^Hermes/, /^Codex/], { timeout: 60_000 });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.home-grid.phone').first()).toBeVisible();
    await checkFit(cards);
    await shot('03-phone');
    await customize.click();
    await checkFit(tiles);
    const wide = tiles.nth(1);
    await expect.poll(() => wide.evaluate(card => {
        const name = card.querySelector('.name')!;
        const change = card.querySelector('.choice')!;
        return name.scrollWidth <= name.clientWidth && name.getBoundingClientRect().bottom <= change.getBoundingClientRect().top;
    })).toBe(true);
    await shot('04-phone-customize');
    await pick(0, 'Hermes', true);
    await expectDeviceChoice(page);
    await shot('05-phone-before-done');
    await toolbarButton(page, 'Done').click();
    await expect(editor).toHaveCount(0);
    await expect(cards.getByRole('button', { name: /Choose agent|Change agent/ })).toHaveCount(0);
    await expect(cards).toHaveText([/^Hermes/, /^Hermes/, /^Codex/]);
    const afterDone = await saved();
    expect(afterDone.revision).toBe(published.revision);
    expect(afterDone.layout).toEqual(published.layout);
    expect(writes).toEqual([]);
    const open = cards.last().getByRole('button', { name: /^Codex/ });
    await open.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Wait until May for tomatoes', { exact: false }).first()).toBeVisible();
    expect(errors).toEqual([]);
});
