/** Run with `bun server/mcp/__tests__/journey.ts`: made-up data, a scripted agent and nothing outside this computer. */
import { zipSync } from 'fflate';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { registerConnectorOwner } from './fixtures/connectors-cloud-owner';
import { startAgent } from '../../server/mcp/__tests__/agent';

const dot = process.env.OR3_MCP_DOT_ENABLED === 'true';
const pictures = resolve(dot ? 'test-results/or3-mcp-dot-ui/pictures' : 'test-results/or3-mcp/pictures');
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
const box = (page: Page) => page.getByRole('textbox', { name: 'Message input' });
const said = (page: Page, text: string) => page.locator('[data-msg-id]').getByText(text, { exact: true });
const step = (page: Page) => page.locator('.cloud-setup');
const row = (page: Page) => page.locator('[data-cloud-agent] .cloud-row__open');
type Turns = { turns: { requestId: string; text: string; state: string; reply?: { text: string } }[] };

const LOOKS = [['blank', 'light'], ['blank', 'dark'], ['retro', 'light'], ['cyberpunk', 'dark']] as const;
const WIDTHS = [1280, 390] as const;
/** The same screen in every look, and proof that nothing sticks out at the side. */
async function picture(page: Page, name: string) {
    if (dot) {
        await page.screenshot({ path: `${pictures}/${name}.png`, animations: 'disabled' });
        return;
    }
    const original = page.viewportSize()!;
    for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 860 });
        for (const [theme, mode] of LOOKS) {
            await page.evaluate(async ([look, scheme]) => {
                const { $theme } = (window as unknown as { useNuxtApp(): { $theme: { setActiveTheme(name: string): Promise<void>; set(name: string): void } } }).useNuxtApp();
                await $theme.setActiveTheme(look!);
                $theme.set(scheme!);
            }, [theme, mode]);
            await page.waitForTimeout(500);
            expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${name} fits ${width}`).toBeLessThanOrEqual(0);
            await page.screenshot({ path: `${pictures}/${name}-${theme}-${mode}-${width}.png`, animations: 'disabled' });
        }
    }
    await page.setViewportSize(original);
}

async function openAgents(page: Page) {
    await button(page, 'Dismiss welcome').click({ timeout: 2500 }).catch(() => undefined);
    // A reload comes back to the page it was on.
    const add = button(page, 'Add agent').first();
    await expect(add.or(button(page, 'Agents').first())).toBeVisible();
    if (!await add.isVisible()) await button(page, 'Agents').first().click();
}
async function turnOnAgents(page: Page) {
    await page.goto('/chat');
    await button(page, 'Dismiss welcome').click({ timeout: 5000 }).catch(() => undefined);
    await button(page, 'Dashboard').click();
    const panel = page.getByRole('dialog').filter({ has: button(page, 'Close dashboard') });
    await button(page, 'Settings').last().click();
    await panel.getByRole('button', { name: /^Experimental/ }).click();
    const toggle = panel.getByRole('switch', { name: 'Agents (Experimental)' });
    await toggle.click();
    await expect(toggle).toBeChecked();
    await button(page, 'Close dashboard').click();
}

test.beforeAll(() => mkdir(pictures, { recursive: true }));
test.use({ actionTimeout: 20_000, navigationTimeout: 60_000, viewport: { width: 1280, height: 860 } });

test('a cloud agent is connected, answers once, survives reloads and lost connections, and leaves its chat behind', async ({ page, context, baseURL }) => {
    test.setTimeout(600_000);
    const problems: string[] = [];
    page.on('pageerror', error => problems.push(error.message));
    const agent = await startAgent(baseURL!);
    try {
        await registerConnectorOwner(page, baseURL!);
        await turnOnAgents(page);

        // Invite
        await openAgents(page);
        await picture(page, '01-no-agents');
        await button(page, 'Add agent').first().click();
        const choice = page.locator(dot ? '[data-provider=chatgpt]' : '[data-provider=grok]');
        await expect(choice).toBeVisible();
        await picture(page, '02-add-agent');
        await choice.click();
        const consent = await context.newPage();
        if (dot) {
            await expect(step(page).locator('ol > li')).toHaveCount(3);
            await expect(step(page).getByRole('button', { name: 'Copy Server URL' })).toBeVisible();
            await picture(page, '03-before-connecting');
            await consent.goto(agent.authorizationUrl);
            await expect(consent.getByLabel('Code from OR3')).toHaveCount(0);
            await expect(button(consent, 'Connect')).toBeEnabled();
            await picture(consent, '05-sign-in');
            await button(consent, 'Connect').click();
            await expect(consent.getByText('Authorized')).toBeVisible();
            await consent.close();
            await expect(step(page)).toHaveAttribute('data-step', 'subscribe', { timeout: 15000 });
        } else {
            await expect(step(page)).toContainText('go to Grok’s service');
            await picture(page, '03-before-connecting');
            await step(page).getByRole('button', { name: 'Continue' }).click();
            await expect(step(page)).toHaveAttribute('data-step', 'code');
            const code = await step(page).getByText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/).innerText();
            await picture(page, '04-code');

            // Sign in, from the agent's side
            await consent.goto(agent.authorizationUrl);
            const field = consent.getByLabel('Code from OR3');
            await field.fill('012 345');
            await button(consent, 'Continue').click();
            await expect(consent.getByRole('alert')).toContainText('for comparison only');
            await field.fill('AAAA-AAAA');
            await button(consent, 'Continue').click();
            await expect(consent.getByRole('alert')).toContainText('unused invitation');
            await picture(consent, '05-sign-in');
            await field.fill(code.toLowerCase());
            await button(consent, 'Continue').click();
            const number = await consent.locator('.consent__challenge').innerText();
            expect(number).toMatch(/^\d{3} \d{3}$/);
            await picture(consent, '06-number');
            await button(consent, 'Continue').click();
            await expect(consent.getByText('Authorized')).toBeVisible();
            await consent.close();

            // Confirm: the same number, after a reload in the middle
            await expect(step(page)).toHaveAttribute('data-step', 'compare');
            await expect(step(page).getByText(number, { exact: true })).toBeVisible();
            await picture(page, '07-compare');
        }
        await page.reload();
        await openAgents(page);
        await expect(row(page)).toContainText('Finish setting up');
        await picture(page, '08-unfinished');
        await page.setViewportSize({ width: 390, height: 844 });
        await button(page, 'Open sidebar').click();
        await page.waitForTimeout(400);
        await page.screenshot({ path: `${pictures}/08-unfinished-phone-list.png` });
        await page.setViewportSize({ width: 1280, height: 860 });
        await row(page).click();
        if (!dot) await step(page).getByRole('button', { name: 'Yes, it’s the same' }).click();

        if (dot) {
            await expect(step(page)).toHaveAttribute('data-step', 'subscribe');
            await expect(step(page)).toContainText('inbox.message');
            await picture(page, '09-subscribe');
            await agent.subscribe();
        } else {
            await expect(step(page)).toHaveAttribute('data-step', 'routine');
            await picture(page, '09-routine');
            await step(page).getByLabel('URL').fill(agent.routineUrl);
            await step(page).getByLabel('Key').fill(agent.routineKey);
            await button(page, 'Save and test').click();
        }
        await expect(step(page)).toHaveAttribute('data-step', 'test', { timeout: 20000 });
        await picture(page, '10-testing');
        await agent.answer();
        await expect(step(page)).toHaveAttribute('data-step', 'done', { timeout: 20_000 });
        await picture(page, '11-connected');
        await button(page, 'Open chat').click();
        const agentName = dot ? 'ChatGPT Dot' : 'Grok Bot';
        await expect(page.getByText('Message ' + agentName, { exact: true })).toBeVisible();
        await expect(box(page)).toBeFocused();
        const id = await page.locator('[data-cloud-agent]').getAttribute('data-cloud-agent');
        const read = async () => (await (await page.request.get(`/api/agents/cloud/${id}/turns`)).json() as Turns).turns;

        // Write, and reload while it waits
        await box(page).fill('What is on my list today?');
        await box(page).press('Enter');
        await expect(said(page, 'What is on my list today?')).toBeVisible();
        await expect(box(page)).toHaveValue('');
        await box(page).fill('A second thought');
        await box(page).press('Enter');
        await expect(page.locator('.cloud-notice')).toContainText('Still waiting for ' + agentName);
        await expect(box(page)).toHaveValue('A second thought');
        await picture(page, '12-waiting');
        await page.reload();
        await expect(said(page, 'What is on my list today?')).toBeVisible();
        await expect(box(page)).toHaveValue('A second thought');
        const archive = Buffer.from(zipSync({ 'garden.txt': Buffer.from('Water the lemon tree') }));
        const logo = await readFile('public/logos/logo-192.png');
        await agent.answer('Two things: call the garden shop, and water the lemon tree.', [
            { name: 'logo.png', dataBase64: logo.toString('base64') },
            { name: 'garden.zip', dataBase64: archive.toString('base64') },
        ]);
        await expect(said(page, 'Two things: call the garden shop, and water the lemon tree.')).toBeVisible({ timeout: 20_000 });
        await expect(page.locator('.cloud-notice')).toHaveCount(0);

        // Waking it twice for the same message changes nothing
        const { requestId } = (await read()).at(-1)!;
        const wake = await fetch(agent.routineUrl, { method: 'POST', body: JSON.stringify({ reference: requestId }),
            headers: { authorization: `Bearer ${agent.routineKey}`, 'content-type': 'application/json' } });
        expect(wake.status).toBe(200);
        await expect(agent.answer('A second answer')).rejects.toThrow('Unexpected request');
        await page.reload();
        await expect(said(page, 'Two things: call the garden shop, and water the lemon tree.')).toHaveCount(1);
        await expect(said(page, 'A second answer')).toHaveCount(0);

        const image = page.getByRole('img', { name: 'logo.png', exact: true });
        await expect(image).toBeVisible();
        await expect.poll(() => image.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
        const zip = page.getByRole('link', { name: 'Download garden.zip' });
        await expect(zip).toBeVisible();
        const downloading = page.waitForEvent('download');
        await zip.click();
        const download = await downloading;
        expect(download.suggestedFilename()).toBe('garden.zip');
        expect((await readFile(await download.path())).equals(archive)).toBe(true);
        await page.screenshot({ path: `${pictures}/12-attachments.png`, animations: 'disabled' });
        await page.setViewportSize({ width: 390, height: 844 });
        await zip.scrollIntoViewIfNeeded();
        await expect(zip).toBeInViewport();
        await expect(page.getByRole('link', { name: 'Download logo.png' })).toBeVisible();
        await page.screenshot({ path: `${pictures}/12-attachments-phone.png`, animations: 'disabled' });
        await page.setViewportSize({ width: 1280, height: 860 });

        // Offline: the words stay, and are sent once when asked again
        await context.setOffline(true);
        await box(page).fill('Remind me at six');
        await button(page, 'Send message').click();
        await expect(page.locator('.cloud-notice')).toContainText('You’re offline');
        await expect(box(page)).toHaveValue('Remind me at six');
        // Themes can't be fetched without a connection, so only the present look.
        await page.screenshot({ path: `${pictures}/13-offline-1280.png` });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.screenshot({ path: `${pictures}/13-offline-390.png` });
        await page.setViewportSize({ width: 1280, height: 860 });
        await context.setOffline(false);
        await expect(button(page, 'Send message')).toBeEnabled();
        await button(page, 'Send message').click();
        await expect(box(page)).toHaveValue('');
        // Record a small local WebM with Chromium's own codec, without a binary fixture.
        const video = await page.evaluate(async () => {
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d')!;
            const stream = canvas.captureStream(12);
            const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
            const result = new Promise<Blob>(resolve => { recorder.ondataavailable = event => resolve(event.data); });
            recorder.start();
            for (let i = 0; i < 4; i++) {
                ctx.fillRect(i * 70, 30, 50, 70);
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            recorder.stop();
            stream.getTracks().forEach(track => track.stop());
            return Array.from(new Uint8Array(await (await result).arrayBuffer()));
        });
        await agent.answer('I will.\n\n- **18:00** water the lemon tree\n- then the garden shop', [
            { name: 'preview.webm', dataBase64: Buffer.from(video).toString('base64') },
        ]);
        const player = page.locator('video[aria-label="preview.webm"]');
        await expect(player).toBeVisible({ timeout: 20_000 });
        await player.evaluate(async (el: HTMLVideoElement) => { el.muted = true; await el.play(); });
        await expect.poll(() => player.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBeGreaterThan(0);
        await expect(page.getByRole('link', { name: 'Download preview.webm' })).toBeVisible();
        await expect(page.locator('[data-msg-id]').getByText('I will.')).toBeVisible({ timeout: 20_000 });
        expect((await read()).filter(turn => turn.text === 'Remind me at six')).toHaveLength(1);
        await picture(page, '14-chat');

        // The phone. The connection breaks after the server took the message, and it still isn't sent twice.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.route('**/turns', async route => {
            if (route.request().method() !== 'POST') return route.fallback();
            await route.fetch();
            await route.abort();
        });
        await box(page).fill('From my phone');
        await button(page, 'Send message').click();
        await expect(said(page, 'From my phone')).toBeVisible();
        await expect(page.getByText('Waiting for ' + agentName, { exact: true }).last()).toBeVisible();
        await page.unroute('**/turns');
        expect((await read()).filter(turn => turn.text === 'From my phone')).toHaveLength(1);
        await agent.answer('Hello, phone.');
        await expect(said(page, 'Hello, phone.')).toBeVisible({ timeout: 20_000 });
        await page.setViewportSize({ width: 1280, height: 860 });

        // Beside agents on a linked computer, which then goes away. The cloud chat doesn't depend on it.
        await page.goto('/chat?or3-agents=linked');
        const computer = page.getByLabel(/^Stand-ins: linked/);
        await computer.getByRole('button', { name: 'Link your device' }).click();
        await expect(computer).toContainText('Waiting for a device');
        await computer.getByRole('button', { name: 'Link to the first computer' }).click();
        await computer.getByRole('alertdialog').getByRole('button', { name: 'Allow' }).click();
        await expect(computer).toContainText(': connected');
        const fold = () => computer.locator('summary').click();
        await fold();
        await openAgents(page);
        const local = page.locator('.agent-row').filter({ hasText: 'Hermes' });
        await expect(local).toBeVisible();
        // The heading names the choices, also for a screen reader.
        await page.getByRole('button', { name: 'New', exact: true }).click();
        await page.getByRole('button', { name: 'New chat with an agent' }).click();
        const choices = page.getByRole('group', { name: 'New chat with' });
        await expect(choices.getByRole('menuitem', { name: 'Hermes' })).toBeVisible();
        await page.waitForTimeout(400);
        await page.screenshot({ path: `${pictures}/15-new-chat-with-1280.png` });
        await page.keyboard.press('Escape');
        await expect(choices).toHaveCount(0);
        await row(page).click();
        await expect(said(page, 'Hello, phone.')).toBeVisible();
        await box(page).fill('Are you still there?');
        await box(page).press('Enter');
        await expect(said(page, 'Are you still there?')).toBeVisible();
        await box(page).fill('A half-written thought');
        await fold();
        await computer.getByRole('button', { name: 'Go to sleep' }).click();
        await fold();
        await expect(local.getByRole('button', { name: 'New chat with Hermes' })).toHaveCount(0);
        await agent.answer('Yes, I don’t need that computer.');
        await expect(said(page, 'Yes, I don’t need that computer.')).toBeVisible({ timeout: 20_000 });
        await expect(box(page)).toHaveValue('A half-written thought');
        await page.screenshot({ path: `${pictures}/15-computer-away-1280.png` });
        await fold();
        await computer.getByRole('button', { name: 'Wake up' }).click();
        await fold();
        await expect(local.getByRole('button', { name: 'New chat with Hermes' })).toBeVisible({ timeout: 30_000 });
        await expect(box(page)).toHaveValue('A half-written thought');
        await box(page).fill('');
        await page.goto('/chat?or3-agents=off');
        await openAgents(page);
        await row(page).click();
        await expect(said(page, 'Yes, I don’t need that computer.')).toBeVisible();

        // Disconnect, with the chat kept
        await page.getByRole('main', { name: agentName }).getByRole('button', { name: 'About ' + agentName }).click();
        await picture(page, '15-about');
        await page.locator('[data-ask-end]').click();
        await expect(page.locator('.cloud-details').getByRole('button', { name: 'Cancel' })).toBeFocused();
        await picture(page, '16-disconnect');
        // Taking pictures at both widths replaces the sheet with the desktop dialog.
        if (!dot) await page.locator('.app-modal [data-ask-end]').click();
        await page.locator('[data-end]').click();
        await expect(page.getByRole('dialog').filter({ has: page.locator('.cloud-details') })).toContainText('Disconnected');
        await page.keyboard.press('Escape');
        await expect(page.locator('.cloud-notice')).toContainText(agentName + ' is disconnected');
        await expect(box(page)).toHaveCount(0);
        await picture(page, '17-disconnected');
        await page.reload();
        await expect(said(page, 'Hello, phone.')).toBeVisible();
        // Offscreen files are loaded only as the reader scrolls back to them.
        await said(page, 'What is on my list today?').scrollIntoViewIfNeeded();
        await expect(zip).toBeInViewport();
        await expect(agent.answer('Too late')).rejects.toThrow();
        expect(problems).toEqual([]);
    } finally {
        await context.setOffline(false);
        await agent.close();
    }
});
