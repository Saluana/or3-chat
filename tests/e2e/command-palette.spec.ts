import { expect, test, type Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { openPlainChat } from './fixtures/production-chat-models';

const palette = (page: Page) => page.locator('[data-test="command-palette"]');
const query = (page: Page) =>
    page.locator('[data-test="command-palette-input"]');

async function openPalette(page: Page): Promise<void> {
    await page.keyboard.press(
        process.platform === 'darwin' ? 'Meta+K' : 'Control+K'
    );
    await expect(palette(page)).toBeVisible();
    await expect(query(page)).toBeFocused();
}

async function waitForPaletteHydration(page: Page): Promise<void> {
    const trigger = page
        .getByRole('button', { name: 'Open command palette' })
        .first();
    await expect(trigger).toBeVisible();
    await expect(async () => {
        await trigger.click();
        await expect(palette(page)).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 30_000 });
    await page.keyboard.press('Escape');
    await expect(palette(page)).toBeHidden();
}

test.beforeEach(async ({ page }) => {
    // Complete first-run onboarding before testing pointer events beneath it.
    await page.goto('/?welcome=1');
    await page.getByRole('button', { name: 'Dismiss welcome', exact: true }).click();
    await waitForPaletteHydration(page);
});

test('opens globally, traps one overlay, and restores focus on Escape', async ({
    page,
}) => {
    const trigger = page.getByRole('button', {
        name: 'Open command palette',
    }).first();
    await expect(trigger).toBeVisible();
    await trigger.focus();
    await openPalette(page);

    await page.keyboard.press(
        process.platform === 'darwin' ? 'Meta+K' : 'Control+K'
    );
    await expect(palette(page)).toHaveCount(1);
    await expect(query(page)).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(palette(page)).toBeHidden();
    await expect(trigger).toBeFocused();
});

test('requires two clicks and locks the first-click preview selection', async ({
    page,
}) => {
    await openPalette(page);
    const options = page.getByRole('option');
    await expect(options.first()).toBeVisible({ timeout: 30_000 });

    const first = options.first();
    await first.click();
    await expect(palette(page)).toBeVisible();
    await expect(first).toHaveAttribute('aria-selected', 'true');

    if ((await options.count()) > 1) {
        await options.nth(1).hover();
        await expect(first).toHaveAttribute('aria-selected', 'true');
    }

    await first.click();
    await expect(palette(page)).toBeHidden();
});

test('keeps mobile search and Cancel below the status bar', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
        document.documentElement.style.setProperty('--or3-device-safe-top', '59px');
    });
    await openPalette(page);
    const cancel = palette(page).getByRole('button', { name: 'Close search' });
    for (const control of [query(page), cancel]) {
        await expect.poll(async () => (await control.boundingBox())?.y).toBeGreaterThanOrEqual(59);
    }
    await cancel.click();
    await expect(palette(page)).toBeHidden();
});

test('fits the mobile viewport without horizontal overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 740 });
    await openPalette(page);

    const box = await palette(page).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.width).toBeLessThanOrEqual(390);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    // Scroll dimensions are unscaled CSS pixels; compare them in the same coordinate system.
    const { scrollWidth, clientWidth } = await palette(page).evaluate(
        (element) => ({ scrollWidth: element.scrollWidth, clientWidth: element.clientWidth })
    );
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});

test('typing a new query cannot execute a stale result with Enter', async ({ page }, info) => {
    await openPalette(page);
    await expect(page.getByRole('option', { name: 'New chat Start a new chat thread', exact: true })).toBeVisible();
    const tabsBefore = await page.getByRole('tab').count();
    await query(page).fill('zzzz-no-result-browser-qa');
    await query(page).press('Enter');
    await expect(palette(page)).toBeVisible();
    await expect(page.getByRole('option')).toHaveCount(0);
    await expect(page.getByRole('tab')).toHaveCount(tabsBefore);
    const path = info.outputPath('palette-immediate-enter.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach('palette-immediate-enter', { path, contentType: 'image/png' });
});

test('mobile commands run on the first tap', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 740 });
    await openPalette(page);
    await page.getByRole('option', { name: 'New document Create a new document', exact: true }).click();
    await expect(palette(page)).toBeHidden();
    await expect(page.getByRole('textbox', { name: 'Document title', exact: true })).toBeVisible();
});

test('mobile previews preserve search, reopen safely, and open the selected document', async ({ page }, info) => {
    // Create the record through the real command and document editor.
    await openPalette(page);
    await query(page).fill('cmd: new document');
    await expect(page.locator('[aria-busy="false"]').getByRole('option', { name: 'New document Create a new document', exact: true, selected: true })).toBeVisible();
    await query(page).press('Enter');
    const title = page.getByRole('textbox', { name: 'Document title', exact: true });
    await expect(title).toBeVisible();
    await title.fill('Mobile preview checklist');
    await title.press('Tab');

    await page.setViewportSize({ width: 390, height: 740 });
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
    await page.getByRole('button', { name: 'Search everything', exact: true }).click();
    await expect(palette(page)).toBeVisible();
    await query(page).fill('doc: Mobile preview checklist');
    const result = page.getByRole('option', { name: /Mobile preview checklist/ });
    await expect(result).toBeVisible();
    await expect(result).not.toContainText('"type":"doc"');
    const scrollBefore = await page.locator('.or3-palette-results').evaluate(element => element.scrollTop);
    await result.click();
    const sheet = page.getByRole('dialog', { name: 'Result preview', exact: true });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole('heading', { name: 'Mobile preview checklist', exact: true })).toBeVisible();
    await expect(sheet).not.toContainText('"type":"doc"');
    await expect(query(page)).not.toBeFocused();
    // The visible grab handle must dismiss the sheet, not pan the palette.
    const handle = sheet.locator('span.h-1.w-10');
    await expect(handle).toBeVisible();
    // Finish the entry animation before measuring the handle for the drag.
    await sheet.evaluate(element => {
        for (const animation of element.getAnimations({ subtree: true })) animation.finish();
    });
    const handleBox = (await handle.boundingBox())!;
    const sheetTop = (await sheet.boundingBox())!.y;
    const touchSession = await page.context().newCDPSession(page);
    const touch = async (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', offset = 0) => {
        await touchSession.send('Input.dispatchTouchEvent', {
            type,
            touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{
                x: handleBox.x + handleBox.width / 2,
                y: handleBox.y + handleBox.height / 2 + offset,
            }],
        });
    };
    // A real touch stream must move the sheet without the scroll guard
    // swallowing it. A cancelled drag below the dismissal threshold snaps back.
    await touch('touchStart');
    await touch('touchMove', 70);
    await expect.poll(async () => (await sheet.boundingBox())!.y).toBeGreaterThan(sheetTop + 50);
    await touch('touchCancel');
    await expect(sheet).toBeVisible();
    await expect.poll(async () => (await sheet.boundingBox())!.y).toBeCloseTo(sheetTop, 0);

    await touch('touchStart');
    await touch('touchMove', 25);
    // Holding still before release is not a flick, even after a quick move.
    await page.waitForTimeout(120);
    await touch('touchEnd');
    await expect(sheet).toBeVisible();
    await expect.poll(async () => (await sheet.boundingBox())!.y).toBeCloseTo(sheetTop, 0);
    await touchSession.detach();

    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 160, { steps: 10 });
    await page.mouse.up();
    await expect(sheet).toBeHidden();
    await expect(query(page)).toHaveValue('doc: Mobile preview checklist');
    expect(await page.locator('.or3-palette-results').evaluate(element => element.scrollTop)).toBe(scrollBefore);

    // A second tap after dismissal must preview again, not execute the old
    // desktop second-click action.
    await result.click();
    await expect(sheet).toBeVisible();
    const path = info.outputPath('mobile-document-preview.png');
    await page.screenshot({ path, animations: 'disabled' });
    await info.attach('mobile-document-preview', { path, contentType: 'image/png' });
    await sheet.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(palette(page)).toBeHidden();
    await expect(sheet).toBeHidden();
    await expect(title).toHaveValue('Mobile preview checklist');
    await expect(page.getByTestId('sidebar')).toHaveAttribute('inert', '');
    await expect(page.getByTestId('sidebar')).not.toBeInViewport();
    await expect(title).toBeInViewport();

    // The existing More sheet uses the same handle behavior and must retain
    // its own close animation and reopen correctly after dragging.
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
    await page.getByRole('button', { name: 'More options', exact: true }).click();
    const moreSheet = page.locator('#mobile-nav-more-sheet');
    await expect(moreSheet).toBeVisible();
    // This sheet disables pointer events during entry. Wait for its handle
    // to be stationary and interactive before dispatching a real drag.
    await moreSheet.locator('.more-sheet-handle-hit').hover({ trial: true });
    const moreHandle = (await moreSheet.locator('.more-sheet-handle-hit').boundingBox())!;
    await page.mouse.move(moreHandle.x + moreHandle.width / 2, moreHandle.y + moreHandle.height / 2);
    await page.mouse.down();
    await page.mouse.move(moreHandle.x + moreHandle.width / 2, moreHandle.y + 160, { steps: 10 });
    await page.mouse.up();
    await expect(moreSheet).toBeHidden();
    await page.getByRole('button', { name: 'More options', exact: true }).click();
    await expect(moreSheet).toBeInViewport();
    await page.getByRole('button', { name: 'Close more menu', exact: true }).click({ position: { x: 10, y: 10 } });
    await expect(moreSheet).toBeHidden();
});

test.describe('iOS keyboard scrolling', () => {
    test.use({
        hasTouch: true,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 Version/26.5 Mobile/15E148 Safari/604.1',
    });

    test('routes keyboard-era swipes into results and prevents page panning', async ({ page }, info) => {
        await page.setViewportSize({ width: 390, height: 740 });
        await page.evaluate(() => {
            const viewport = Object.assign(new EventTarget(), {
                width: innerWidth, height: 320, offsetTop: 0, offsetLeft: 0, scale: 1,
            });
            Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
            window.dispatchEvent(new Event('resize'));
        });
        await openPalette(page);
        const results = page.locator('.or3-palette-results');
        await expect(page.getByRole('option').first()).toBeVisible();
        await expect.poll(() => results.evaluate(el => el.clientHeight)).toBeGreaterThan(320);
        await expect.poll(() => results.evaluate(element => {
            const style = getComputedStyle(element);
            const zoom = Number(style.getPropertyValue('--app-ui-zoom')) || 1;
            return Number.parseFloat(style.paddingBottom) * zoom;
        })).toBeCloseTo(420);
        await palette(page).evaluate(element => {
            for (const animation of element.closest('[role="dialog"]')!.getAnimations({ subtree: true })) animation.finish();
        });
        const background = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
        const queryTop = (await query(page).boundingBox())!.y;
        const swipe = async (selector: string, ending: 'flick' | 'stationary' | 'tiny-move' | 'held' = 'flick') => page.locator(selector).evaluate(async (element, ending) => {
            const target = element.querySelector('[role="option"]') ?? element;
            const send = (type: string, y: number) => {
                const touch = new Touch({ identifier: 1, target, clientX: 180, clientY: y });
                const event = new TouchEvent(type, { bubbles: true, cancelable: true,
                    touches: type === 'touchend' ? [] : [touch], changedTouches: [touch],
                });
                target.dispatchEvent(event);
                return event.defaultPrevented;
            };
            send('touchstart', 260);
            await new Promise(resolve => setTimeout(resolve, 16));
            send('touchmove', 200);
            await new Promise(resolve => setTimeout(resolve, 16));
            send('touchmove', 140);
            await new Promise(resolve => setTimeout(resolve, 16));
            const prevented = send('touchmove', 100);
            if (ending !== 'flick') {
                // WebKit can deliver a last stationary/subpixel sample as a
                // finger lifts. It must not erase the speed of the swipe.
                await new Promise(resolve => setTimeout(resolve, ending === 'held' ? 140 : 16));
                send('touchmove', ending === 'tiny-move' ? 99.8 : 100);
            }
            send('touchend', 100);
            return { prevented, releaseScroll: element.scrollTop };
        }, ending);

        // Dispatch the touch stream directly: native iOS may pan the root
        // instead of scrolling the target while a text field is focused.
        const released = await swipe('.or3-palette-results', 'stationary');
        expect(released.releaseScroll).toBeGreaterThan(100);
        // The list must coast after release, then stop immediately when the
        // user touches it again, while keeping the keyboard and page in place.
        await expect.poll(() => results.evaluate(el => el.scrollTop)).toBeGreaterThan(released.releaseScroll + 30);
        const interrupted = await results.evaluate(async element => {
            const touch = new Touch({ identifier: 2, target: element, clientX: 180, clientY: 200 });
            element.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch], changedTouches: [touch] }));
            const stopped = element.scrollTop;
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const afterFrames = element.scrollTop;
            element.dispatchEvent(new TouchEvent('touchcancel', { bubbles: true, touches: [], changedTouches: [touch] }));
            return { stopped, afterFrames };
        });
        expect(interrupted.afterFrames).toBe(interrupted.stopped);
        await results.evaluate(el => { el.scrollTop = 0; });
        const tinyRelease = await swipe('.or3-palette-results', 'tiny-move');
        await expect.poll(() => results.evaluate(el => el.scrollTop)).toBeGreaterThan(tinyRelease.releaseScroll + 30);
        // A deliberate pause before lifting should still stop the list.
        const held = await swipe('.or3-palette-results', 'held');
        const afterHold = await results.evaluate(async element => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return element.scrollTop;
        });
        expect(afterHold).toBe(held.releaseScroll);
        await expect(query(page)).toBeFocused();
        expect((await swipe('.or3-palette-query')).prevented).toBe(true);
        expect(await page.evaluate(() => ({ x: scrollX, y: scrollY }))).toEqual(background);
        expect((await query(page).boundingBox())!.y).toBe(queryTop);

        await page.locator('.or3-palette-filters').evaluate(element => {
            for (const [type, x] of [['touchstart', 280], ['touchmove', 100], ['touchend', 100]] as const) {
                const touch = new Touch({ identifier: 1, target: element, clientX: x, clientY: 80 });
                element.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true,
                    touches: type === 'touchend' ? [] : [touch], changedTouches: [touch],
                }));
            }
        });
        expect(await page.locator('.or3-palette-filters').evaluate(el => el.scrollLeft)).toBeGreaterThan(100);

        // Reaching the end must not hand the gesture to the background page.
        await results.evaluate(el => { el.scrollTop = el.scrollHeight; });
        expect((await swipe('.or3-palette-results')).prevented).toBe(true);
        expect(await page.evaluate(() => ({ x: scrollX, y: scrollY }))).toEqual(background);
        const path = info.outputPath('ios-keyboard-contained-scroll.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('ios-keyboard-contained-scroll', { path, contentType: 'image/png' });
        await page.getByRole('button', { name: 'Close search', exact: true }).click();
        await expect(palette(page)).toBeHidden();
        await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
        await expect(page.getByRole('dialog', { name: 'Navigation', exact: true })).toBeVisible();
    });
});

test('opens only one palette after a missing document returns to documents', async ({ page }) => {
    await page.goto('/docs/launch-qa-missing-document');
    await expect(page).toHaveURL(/\/docs(?:\?|$)/);
    const welcomeDismiss = page.getByRole('button', { name: 'Dismiss welcome', exact: true });
    while (await welcomeDismiss.count()) await welcomeDismiss.last().click();
    await page.getByRole('button', { name: 'Open command palette' }).click();
    await expect(palette(page)).toHaveCount(1);
    await expect(query(page)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(palette(page)).toHaveCount(0);

    const tabsBefore = await page.getByRole('tab').count();
    await openPalette(page);
    await query(page).fill('new chat');
    await expect(page.locator('[aria-busy="false"]').getByRole('option', { name: 'New chat Start a new chat thread', exact: true, selected: true })).toBeVisible();
    await query(page).press('Enter');
    await expect(page.getByRole('tab')).toHaveCount(tabsBefore + 1);
});

test('a palette-selected prompt applies to and survives reload of a blank chat', async ({ page }) => {
    // A blank chat can remount the forced welcome preview while restoring its tab.
    const welcomeDismiss = page.getByRole('button', { name: 'Dismiss welcome', exact: true });
    await page.addLocatorHandler(welcomeDismiss, button => button.click());
    await openPalette(page);
    await query(page).fill('new system prompt');
    await expect(page.locator('[aria-busy="false"]').getByRole('option', { name: 'New system prompt Create and edit a new system prompt', exact: true, selected: true })).toBeVisible();
    await query(page).press('Enter');
    const promptDialog = page.getByRole('dialog', { name: 'System Prompts' });
    await promptDialog.getByRole('textbox', { name: 'Prompt title' }).fill('Palette prompt QA');
    await promptDialog.getByRole('textbox', { name: 'System prompt instructions' }).fill('Respond briefly.');
    await promptDialog.getByRole('button', { name: 'Back to list' }).click();
    await promptDialog.getByRole('button', { name: 'Use in chat' }).click();
    await promptDialog.getByRole('button', { name: 'Close system prompts' }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('button', { name: 'System prompt for this chat' })).toContainText('Palette prompt QA');
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Message input', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('button', { name: 'System prompt for this chat' })).toContainText('Palette prompt QA');
});

test('search and open mentions follow renames, content edits, deletion, and workspace changes', async ({ page }, info) => {
    // Exercise the normal mounted editors and DB mutation owners in a disposable
    // browser profile. Module imports are test-side; no production test API.
    const seed = await page.evaluate(async () => {
        const db = await import(/* @vite-ignore */ String('/_nuxt/db/documents.ts'));
        const document = await db.createDocument({ title: 'Orchid reference', content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First evidence' }] }] } });
        return document.id;
    });
    await openPalette(page);
    await query(page).fill('doc: Orchid');
    await expect(page.getByRole('option', { name: /Orchid reference/ })).toBeVisible();
    await expect(page.locator('.or3-palette-preview')).toContainText('First evidence');
    await page.evaluate(async id => {
        const db = await import(/* @vite-ignore */ String('/_nuxt/db/documents.ts'));
        await db.updateDocument(id, { title: 'Orchid renamed', content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Edited evidence' }] }] } });
    }, seed);
    await expect(page.getByRole('option', { name: /Orchid renamed/ })).toBeVisible();
    await expect(page.locator('.or3-palette-preview')).toContainText('Edited evidence');
    await expect(page.locator('.or3-palette-preview')).not.toContainText('First evidence');
    await page.keyboard.press('Escape');
    await page.goto('/chat');
    const input = page.getByRole('textbox', { name: 'Message input', exact: true });
    await input.fill('@Orchid');
    const mentions = page.locator('[data-context="mentions"]');
    await expect(mentions.getByRole('option', { name: /Orchid renamed/ })).toBeVisible();
    await page.evaluate(async id => {
        const db = await import(/* @vite-ignore */ String('/_nuxt/db/documents.ts'));
        await db.updateDocument(id, { title: 'Cobalt renamed' });
    }, seed);
    await expect(mentions.getByRole('option', { name: /Orchid/ })).toHaveCount(0);
    await input.fill('@');
    await mentions.getByPlaceholder('Search mentions…').click();
    await mentions.getByPlaceholder('Search mentions…').fill('Cobalt');
    await expect(mentions.getByPlaceholder('Search mentions…')).toBeFocused();
    await expect(mentions.getByRole('option', { name: /Cobalt renamed/ })).toBeVisible();
    await expect(mentions.getByPlaceholder('Search mentions…')).toBeFocused();
    await page.evaluate(async id => {
        const db = await import(/* @vite-ignore */ String('/_nuxt/db/documents.ts'));
        await db.softDeleteDocument(id);
    }, seed);
    await expect(mentions.getByRole('option')).toHaveCount(0);
    await page.evaluate(async () => {
        const db = await import(/* @vite-ignore */ String('/_nuxt/db/documents.ts'));
        await db.createDocument({ title: 'Cobalt workspace A', content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Private to workspace A' }] }] } });
    });
    await expect(mentions.getByRole('option', { name: /Cobalt workspace A/ })).toBeVisible();
    await page.evaluate(async () => {
        const { setActiveWorkspaceDb } = await import(/* @vite-ignore */ String('/_nuxt/db/client.ts'));
        setActiveWorkspaceDb(`freshness-browser-${crypto.randomUUID()}`);
    });
    await expect(mentions.getByRole('option')).toHaveCount(0);
    const proof = info.outputPath('search-mentions-freshness.png');
    await page.screenshot({ path: proof, animations: 'disabled' });
    await info.attach('search-mentions-freshness', { path: proof, contentType: 'image/png' });
    await info.attach('search-mentions-checks', { body: JSON.stringify({ documentId: seed,
        checks: ['palette rename', 'selected preview edit', 'open picker rename', 'picker search', 'open picker deletion', 'workspace switch retires results'] }), contentType: 'application/json' });
});

test.describe('mobile mention input', () => {
    test.use({ isMobile: true, hasTouch: true });

    test('opening the picker keeps typing in the composer until the user taps a control', async ({ page }) => {
        test.skip(process.env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS !== 'true', 'Uses the production workspace fixture.');
        // The shared onboarding hook uses the desktop palette button.
        await page.setViewportSize({ width: 390, height: 844 });
        await openPlainChat(page, 'workspace=1');
        const input = page.getByRole('textbox', { name: 'Message input', exact: true });
        // Cover the mounted editor as well as the early input journeys above.
        await input.and(page.locator('.ProseMirror')).tap();
        await page.keyboard.type('@Workspace');
        const picker = page.locator('[data-context="mentions"]');
        const match = picker.getByRole('option', { name: /Workspace evidence/ });
        await expect(match).toBeVisible();
        // Use real keyboard events. Locator.press would silently refocus the editor.
        await page.keyboard.press('x');
        await expect(input).toHaveText('@Workspacex');
        await page.keyboard.press('Backspace');
        await expect(input).toHaveText('@Workspace');
        await expect(input).toBeFocused();
        const search = picker.getByPlaceholder('Search mentions…');
        await search.tap();
        await page.keyboard.type('evidence');
        await expect(search).toHaveValue('evidence');
        await expect(search).toBeFocused();
        await match.tap();
        await expect(picker).toBeHidden();
        await expect(input).toContainText('Workspace evidence');
        await expect(input).toBeFocused();
    });
});

test('AI receives current mention title and content after editing a selected reference', async ({ page }, info) => {
    test.skip(process.env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS !== 'true', 'Uses the deterministic production chat transport.');
    await openPlainChat(page, 'workspace=1');
    const input = page.getByRole('textbox', { name: 'Message input', exact: true });
    await expect(input).toBeVisible({ timeout: 30_000 });
    const id = await page.evaluate(async () => {
        const db = await import(/* @vite-ignore */ String('/_nuxt/db/documents.ts'));
        return (await db.createDocument({ title: 'Orchid AI original', content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Original reference body' }] }] } })).id;
    });
    await input.fill('@Orchid');
    await page.locator('[data-context="mentions"]').getByRole('option', { name: /Orchid AI original/ }).click();
    await expect(input).toContainText('Orchid AI original');
    await page.evaluate(async id => {
        const db = await import(/* @vite-ignore */ String('/_nuxt/db/documents.ts'));
        await db.updateDocument(id, { title: 'Renamed AI reference', content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Edited reference body' }] }] } });
    }, id);
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    const requests = () => page.evaluate(() => JSON.parse(localStorage.getItem('or3:e2e:plain-requests') ?? '[]') as Array<{ text: string[] }>);
    await expect.poll(async () => (await requests()).length).toBe(1);
    const sent = (await requests())[0]!;
    const reference = sent.text.find(text => text.includes('type="mention"'));
    expect(reference).toContain('Referenced Document: Renamed AI reference');
    expect(reference).toContain('Edited reference body');
    expect(reference).not.toContain('Original reference body');
    expect(reference).not.toContain('Orchid AI original');
    const receipt = info.outputPath('current-mention-model-request.json');
    await writeFile(receipt, JSON.stringify(sent, null, 2));
    await info.attach('current-mention-model-request', { path: receipt, contentType: 'application/json' });
    const proof = info.outputPath('current-mention-model-request.png');
    await page.screenshot({ path: proof, animations: 'disabled' });
    await info.attach('current-mention-model-request', { path: proof, contentType: 'image/png' });
});
