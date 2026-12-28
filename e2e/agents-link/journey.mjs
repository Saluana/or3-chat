import { chromium, webkit, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { saveControl } from './privacy.mjs';
import { computer, until, env } from './stack.mjs';

const wide = { width: 1280, height: 800 };
const narrow = { width: 390, height: 844 };
export async function openPairPage(page) {
    await expect(page.getByText('A computer is ready to link', { exact: true })).toHaveCount(0);
    await page.goto('/agents/pair');
    await page.locator('[data-link]').waitFor({ timeout: 32000 });
}
export const pin = '493817';

export function account(browser, origin, owner) {
    return async function signedIn(register, email = owner.email) {
        const context = await browser.newContext({ baseURL: origin, viewport: wide });
        const response = await context.request.post('/api/basic-auth/' + (register ? 'register' : 'sign-in'), {
            headers: { origin, 'x-or3-cloud-intent': 'mutation' },
            data: { email, password: owner.password, ...(register && { confirmPassword: owner.password }) },
        });
        assert.ok(response.ok(), 'Sign in ' + response.status());
        const page = await context.newPage();
        page.setDefaultTimeout(15000);
        return page;
    };
}

export async function setupPin(area) {
    const setup = area.locator('.linked-setup').first();
    if (await setup.getByText('Use a PIN instead').isVisible())
        await setup.getByText('Use a PIN instead').click();
    const input = setup.locator('input');
    await input.fill(pin);
    await setup.getByText('Enter it again').waitFor();
    await input.fill(pin);
}

export async function journey({ origin, relayUrl, dir, out, mode, result, markers, restart }) {
    const tag = randomUUID().slice(0, 8);
    const names = Object.fromEntries(
        ['agent', 'computer', 'title', 'message', 'attachment', 'control'].map((k) => [
            k,
            'Mallow-' + k + '-' + tag,
        ]),
    );
    const host = await computer(join(dir, mode), relayUrl, names);
    // WebKit on macOS hangs while storing the device key with an overridden HOME.
    // Playwright creates a disposable profile and nonpersistent contexts for this browser.
    const browser = mode.startsWith('webkit')
        ? await webkit.launch()
        : await chromium.launch({ env: env(join(dir, mode)) });
    const watchdog = setTimeout(() => void browser.close(), 240000);
    const passkey = mode.endsWith('passkey');
    const owner = { email: tag + '@example.test', password: randomUUID() + 'X!2' };
    markers[mode] = names;
    const stats = result.ms;
    const pass = (name) => {
        result.passed.push(name);
        console.log(mode, name);
    };
    const timed = (name, start) => console.log(mode, name, (stats[name] = Math.round(performance.now() - start)));
    const signedIn = account(browser, origin, owner);
    let b, a;
    async function shot(name, page = b) {
        for (const size of [narrow, wide]) {
            await page.setViewportSize(size);
            await page.waitForTimeout(220);
            if (size.width === 390 && /^(03|04|05|06)/.test(name)) {
                await page
                    .getByRole('button', { name: 'Open sidebar' })
                    .first()
                    .click({ timeout: 1600 })
                    .catch(() => {});
                await page.waitForTimeout(300);
            }
            if (await page.locator('.chat-container-root:visible .approval').first().isVisible()) {
                await page
                    .locator('.chat-container-root:visible .approval')
                    .last()
                    .evaluate((card) => card.scrollIntoView({ block: 'center' }));
                await page.waitForTimeout(180);
            }
            await page.screenshot({
                timeout: 8000,
                path: join(out, mode + '-' + name + '-' + size.width + '.png'),
            });
        }
    }
    async function mobileComposerGap() {
        await b.setViewportSize(narrow);
        const button = b.locator('.chat-mobile-nav:visible button').first();
        await button.waitFor();
        await b.waitForTimeout(350);
        const nav = await button.boundingBox();
        const box = await b.locator('[data-chat-input]:visible').first().boundingBox();
        assert.ok(nav && box, 'Phone navigation and composer are visible');
        const gap = nav.y - box.y - box.height;
        await b.setViewportSize(wide);
        return gap;
    }
    try {
        a = await signedIn(true);
        b = await signedIn(false);
        const other = await signedIn(true, 'other-' + owner.email);
        await saveControl(other.request, origin, names.control);
        await b.goto('/chat', { timeout: 180000 });
        await b.locator('body').getByText('Start a chat', { exact: true }).first().waitFor({ timeout: 90000 });
        // Leave first-run onboarding intact, as it would be on a new phone.

        assert.equal(await b.getByRole('button', { name: 'Agents', exact: true }).count(), 0);
        const ordinaryGap = await mobileComposerGap();
        const start = performance.now();
        const {
            link: { offer },
        } = await host.api('POST', 'link', {});
        assert.equal(JSON.parse(offer.route.data).relay, relayUrl);
        await a.goto('/agents/link#offer=' + Buffer.from(JSON.stringify(offer)).toString('base64url'), {
            timeout: 120000,
        });
        await a.getByRole('button', { name: 'Link your device' }).click();
        await a.getByText(/This computer is ready to link/).waitFor({ timeout: 60000 });
        const otherOffers = await other.request.get('/api/agents/link-offers');
        assert.ok(otherOffers.ok());
        assert.deepEqual((await otherOffers.json()).offers, []);
        pass('offer and account isolation');
        await openPairPage(b);
        timed('pairing page', start);
        await shot('01-offer', a);
        await shot('02-pairing-page');
        // One tap turns Agents on and starts linking.
        await b.setViewportSize(narrow);
        const tap = performance.now();
        await b.getByRole('button', { name: 'Link your device', exact: true }).first().click();
        const code = b.locator('.linked-linking__code');
        await code.waitFor({ timeout: 30000 });
        await expect(b.getByRole('button', { name: 'Dismiss welcome' })).toHaveCount(0);
        timed('code', tap);
        await shot('04-code');
        const allowed = await host.allow((await code.innerText()).replace(/\D/g, ''));
        await b.locator('.linked-setup').first().waitFor();
        await expect(b.getByRole('button', { name: 'Dismiss welcome' })).toHaveCount(0);
        timed('ready', allowed);
        pass('pairing page, matching code and Allow');
        await until(
            async () => {
                const response = await a.request.get('/api/agents/link-offers');
                return response.ok() && (await response.json()).offers.length === 0;
            },
            'consumed offer removal',
            3000,
        );
        await shot('05-setup');
        let assertions = 0;
        if (passkey) {
            const cdp = await b.context().newCDPSession(b);
            cdp.on('WebAuthn.credentialAsserted', () => assertions++);
            await cdp.send('WebAuthn.enable');
            await cdp.send('WebAuthn.addVirtualAuthenticator', {
                options: {
                    protocol: 'ctap2',
                    transport: 'internal',
                    hasResidentKey: true,
                    hasUserVerification: true,
                    isUserVerified: true,
                    automaticPresenceSimulation: true,
                },
            });
            await b.getByRole('button', { name: 'Use a passkey', exact: true }).first().click();
        } else {
            await setupPin(b);
        }
        await b.locator('.agent-open').first().waitFor();
        await shot('06-list');
        const opening = performance.now();
        await b.locator('.agent-open').first().click();
        const editor = b.locator('.chat-container-root:visible .agent-composer .tiptap.ProseMirror').first();
        await editor.waitFor();
        timed('openChat', opening);
        await shot('07-chat');
        const agentGap = await mobileComposerGap();
        assert.ok(Math.abs(ordinaryGap - agentGap) <= 2, `Phone composer gaps: chat ${ordinaryGap}px, agent ${agentGap}px`);
        pass('matching mobile composer spacing');
        await editor.fill(names.message);
        const sent = performance.now();
        await editor.press('Enter');
        const first = await b.waitForFunction(() => {
            const content = document.querySelector('.chat-container-root[data-or3-agent-thread]')?.innerText || '';
            return content.includes('Here') && content.slice(content.indexOf('Here'), content.indexOf('Here') + 45);
        });
        const partial = await first.jsonValue();
        result.streamed = !partial.includes('simulated agent.');
        timed('first', sent);
        await b
            .locator('.chat-container-root')
            .getByText(/watch it arrive/)
            .first()
            .waitFor();
        await shot('08-sent');
        let thread = host.thread;
        const messages = () => host.api('GET', thread + '/messages');
        const device = 'devices/' + (await host.api('GET', 'devices')).devices[0].deviceId;
        const line = b.locator('.chat-container-root:visible');
        const lock = line.locator('.linked-lock__over');
        const unlock = async () => {
            await lock.waitFor({ timeout: 45000 });
            if (passkey) await lock.locator('.linked-unlock__button').click();
            else await lock.locator('input').fill(pin);
            await lock.waitFor({ state: 'hidden' });
        };
        const send = async (text) => {
            await editor.fill(text);
            await editor.press('Enter');
        };
        const file = b.locator('input[type=file][multiple]').first();
        await file.setInputFiles({
            name: 'letter.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from(names.attachment),
        });
        await b.getByText('letter.txt', { exact: false }).first().waitFor();
        await shot('09-attachment');
        await send('Read this');
        await until(
            async () => (await messages()).messages.some((m) => m.content.includes(names.attachment)),
            'file content on computer',
        );
        await expect(line.getByText(/watch it arrive/)).toHaveCount(2);
        await shot('10-received');
        pass('chat and attachment');
        const ask = '[sim:unanswered_permission]';
        await send(ask);
        await expect(b.locator('.approval__elsewhere')).toContainText('Answer this on ' + names.computer);
        await shot('11-approval-off');
        const draft = 'Half written note';
        await editor.fill(draft);
        await lock.waitFor({ timeout: 18000 });
        await expect(editor).toHaveText(draft);
        await expect(line.getByText(names.message, { exact: true }).first()).toBeVisible();
        await shot('12-locked');
        await lock.locator('.linked-lock__stop').click();
        await until(
            async () => (await messages()).turns.some((t) => t.state === 'cancelled'),
            'stopped on computer',
        );
        await shot('13-stopped');
        if (!passkey) {
            await lock.locator('input').fill('111222');
            await expect(lock.locator('.linked-unlock__note[role=alert]')).toContainText('4 tries left');
            await shot('14-wrong');
        }
        await unlock();
        await expect(editor).toHaveText(draft);
        await shot('15-unlocked');
        await editor.press('Enter');
        await expect(line.getByText(/watch it arrive/)).toHaveCount(3);
        pass('approval off, lock, draft, Stop, unlock, send');
        if (passkey) {
            const [change] = await Promise.all([host.api('PATCH', device, { approvals: true }), host.allow()]);
            assert.ok(change.device.approvals);
            await b.locator('[data-problem]').first().waitFor({ state: 'hidden' });
            for (const method of ['button', 'typed']) {
                const before = assertions;
                await send(ask);
                const choice = b.getByRole('button', { name: 'Allow once', exact: true });
                await choice.waitFor();
                await shot('16-approval-' + method);
                await b.waitForTimeout(600);
                if (method === 'button') await choice.click();
                else await send('yes');
                await expect(line.getByText(/nothing was actually deleted/)).toHaveCount(
                    method === 'button' ? 1 : 2,
                );
                assert.equal(assertions, before + 1, 'fresh passkey assertion');
                await shot('17-approved-' + method);
            }
        } else {
            await lock.waitFor({ timeout: 18000 });
            for (let i = 4; i >= 0; i--) {
                await lock.locator('input').fill('111222');
                if (i) await expect(lock.locator('.linked-unlock__note[role=alert]')).toContainText(i + ' tr');
            }
            await lock.locator('.linked-unlock__blocked').waitFor();
            await shot('16-blocked');
            await host.api('POST', device + '/allow-again', {});
            await lock.locator('.linked-setup').waitFor();
            await shot('17-allowed');
            await setupPin(lock);
            await lock.waitFor({ state: 'hidden' });
        }
        pass(passkey ? 'fresh approval by button and typed yes' : 'wrong PIN, block and Allow again');
        // The practice agent intentionally forgets existing sessions on process exit.
        // Hold the first turn of a new chat so delivery requires a real reply after restart.
        if (await lock.isVisible()) await unlock();
        await b.locator('.agent-row .new-thread').click();
        await line.getByText('Message ' + names.agent, { exact: true }).waitFor();
        const fresh = (await host.api('GET', 'state')).threads.find((t) => 'threads/' + t.id !== thread);
        assert.ok(fresh && !fresh.remoteSessionId);
        thread = 'threads/' + fresh.id;
        const held = 'Carry one parcel';
        await editor.fill(held);
        const stopTime = performance.now();
        await host.stop();
        const hold = line.getByRole('button', { name: 'Send when it’s back' });
        await hold.waitFor({ timeout: 30000 });
        timed('away', stopTime);
        await shot('18-away');
        await hold.click();
        await line.locator('[data-held]').waitFor();
        await shot('19-held');
        const restarted = performance.now();
        await host.start();
        await unlock();
        timed('reconnected', restarted);
        await line.locator('[data-held]').waitFor({ state: 'hidden' });
        await expect(line.getByText(held, { exact: true })).toHaveCount(1);
        await expect(line.getByText(/watch it arrive/)).toHaveCount(1);
        await until(async () => (await messages()).turns[0]?.state === 'completed', 'completed reply');
        const delivered = await messages();
        assert.equal(delivered.turns.length, 1);
        assert.equal(delivered.turns[0].state, 'completed');
        await shot('20-back');
        pass('connector restart and held message');
        // Keep the tab open while the account site is actually down.
        await restart(async () => {
            await send('Site is away');
            await until(
                async () => (await messages()).messages.some((m) => m.content === 'Site is away'),
                'send with site offline',
            );
            await expect(line.getByText(/watch it arrive/)).toHaveCount(2);
            await shot('20-offline');
        });
        await line.locator('.agent-composer:visible').waitFor({ timeout: 90000 });
        await expect(line.getByText('Site is away', { exact: true })).toBeVisible({ timeout: 30000 });
        if (await lock.isVisible()) await unlock();
        await send('Site is back');
        await until(
            async () => (await messages()).messages.some((m) => m.content === 'Site is back'),
            'send after site restart',
        );
        await expect(line.getByText(/watch it arrive/)).toHaveCount(3);
        await shot('20-restarted');
        pass('site outage and restart');

        const openChat = async (page, reload, name = reload ? 'reload' : 'tab') => {
            const start = performance.now();
            if (reload) await page.reload({ timeout: 120000 });
            else await page.goto('/chat', { timeout: 120000 });
            const chat = page.locator('.chat-container-root').getByText(held, { exact: true });
            const agents = page.getByRole('button', { name: 'Agents', exact: true }).first();
            await chat.or(agents).first().waitFor({ timeout: 60000 });
            if (!(await chat.isVisible())) {
                await agents.click();
                await page.locator('.agent-open').first().click();
            }
            await chat.waitFor();
            timed(name, start);
        };
        // The first one also waits for the restarted development site to build its pages.
        await openChat(b, true);
        await openChat(b, true, 'reloadWarm');
        await shot('21-reload');
        const tab = await b.context().newPage();
        await openChat(tab, false);
        await shot('22-second', tab);
        assert.equal((await messages()).messages.filter((m) => m.content === held).length, 1);
        pass('reload, second tab and exactly once');
        await host.api('DELETE', device);
        for (const page of [b, tab]) {
            await page
                .getByText('This device was removed')
                .filter({ visible: true })
                .first()
                .waitFor({ timeout: 20000 });
            const retained = await page.evaluate(
                async (words) => {
                    const contains = (value) => {
                        const data = JSON.stringify(value);
                        return words.some((word) => data.includes(word));
                    };
                    if (contains([document.body.textContent, localStorage, sessionStorage])) return 'page';
                    for (const { name } of await indexedDB.databases()) {
                        const db = await new Promise((resolve, reject) => {
                            const open = indexedDB.open(name);
                            open.onsuccess = () => resolve(open.result);
                            open.onerror = () => reject(open.error);
                        });
                        try {
                            for (const table of db.objectStoreNames) {
                                const rows = await new Promise((resolve, reject) => {
                                    const read = db.transaction(table).objectStore(table).getAll();
                                    read.onsuccess = () => resolve(read.result);
                                    read.onerror = () => reject(read.error);
                                });
                                if (contains(rows)) return table;
                            }
                        } finally {
                            db.close();
                        }
                    }
                    return null;
                },
                [held, names.message, names.attachment],
            );
            assert.equal(retained, null, 'Retained chat text in ' + retained);
            await expect(page.locator('body')).not.toContainText(held);
            await expect(page.locator('body')).not.toContainText(names.message);
        }
        await shot('23-removed');
        pass('removal from both tabs');
        assert.ok(result.streamed, 'Did not observe a partial streamed reply');
    } catch (e) {
        if (b) await shot('fail').catch(() => {});
        throw e;
    } finally {
        clearTimeout(watchdog);
        await browser.close();
        await host.stop();
    }
}
