/**
 * Everything that can go wrong in one chat, in the real screens, with the practice agent. It calls no model.
 * An ordinary chat is checked last, against a pretend OpenRouter that also proves no agent text went there.
 *
 * node e2e/agents-link/practice.mjs output
 * Port 3000 must be free, since the connector only answers its own page there.
 */
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { env, launch, siteStack, stopAll, until } from './stack.mjs';

process.umask(0o077);
assert.ok(process.argv[2], 'Usage: see the top of this file');
const out = resolve(process.argv[2]);
mkdirSync(out, { recursive: true });
const root = resolve(import.meta.dirname, '../..');
const dir = mkdtempSync('/private/tmp/or3-practice-');
const log = join(dir, 'connector.log');
const wide = { width: 1280, height: 800 };
const narrow = { width: 390, height: 844 };
const began = performance.now();
const pass = (name) => console.log(`ok ${name} (${Math.round(performance.now() - began)} ms)`);
let browser;

try {
    const home = join(dir, 'home');
    mkdirSync(home);
    await siteStack(dir, undefined, { relay: false, own: true });
    const start = async () => {
        writeFileSync(log, '');
        const child = launch(process.execPath, ['--experimental-strip-types', join(root, 'packages/agent-connector/src/cli.ts'), 'start', '--print-url'], env(home), log);
        const url = await until(() => {
            assert.equal(child.exitCode, null, readFileSync(log, 'utf8'));
            return /http:\/\/127\.0\.0\.1:3000\S+/.exec(readFileSync(log, 'utf8'))?.[0];
        }, 'the connector');
        return { child, url };
    };
    let connector = await start();
    browser = await chromium.launch({ env: env(dir) });
    const tab = await (await browser.newContext({ viewport: wide })).newPage();
    tab.setDefaultTimeout(20000);
    const faults = [];
    tab.on('pageerror', (error) => faults.push(error.message));
    await tab.addInitScript(() => localStorage.setItem('or3.ai.settings.v1', JSON.stringify({ experimentalAgents: true })));
    // Nothing leaves this computer. What the page tried to send is kept for the last check.
    const id = '~openai/gpt-luna-latest'; // The model a new chat starts with.
    const model = { id, canonical_slug: id, name: 'Pretend model', created: 1, context_length: 100_000, description: '',
        top_provider: { context_length: 100_000, max_completion_tokens: 4096, is_moderated: false },
        architecture: { modality: 'text->text', input_modalities: ['text'], output_modalities: ['text'] },
        supported_parameters: ['tools'], pricing: { prompt: '0', completion: '0' },
        default_parameters: null, per_request_limits: null, supported_voices: null, endpoints: [], links: { details: '' } };
    const outside = [];
    const questions = [];
    await tab.route((url) => !['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname.startsWith('/api/openrouter/'), (route) => {
        const request = route.request();
        const body = request.postData() || '';
        outside.push(body);
        // Straight to OpenRouter, or through this server.
        if (/chat\/completions|openrouter\/stream/.test(request.url())) {
            questions.push(body);
            return route.fulfill({ contentType: 'text/event-stream', body:
                'data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: model.id,
                    choices: [{ index: 0, delta: { role: 'assistant', content: 'An ordinary answer.' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n' });
        }
        return route.fulfill({ json: { data: request.url().includes('/models') ? [model] : [], links: { next: null }, total_count: 1 } });
    });
    const visit = async (url) => {
        await tab.goto(url, { timeout: 180000 });
        await tab.getByRole('dialog').filter({ hasText: 'Welcome to OR3' }).waitFor({ timeout: 6000 }).then(() => tab.keyboard.press('Escape'), () => {});
    };
    await visit(connector.url);

    const dialog = tab.getByRole('dialog');
    const practice = dialog.locator('article').filter({ hasText: 'Practice agent' });
    await expect(async () => {
        if (await practice.isVisible()) return;
        const add = tab.getByRole('button', { name: 'Add agent' }).first();
        if (!await add.isVisible()) await tab.getByRole('button', { name: /^Agents/ }).first().click({ timeout: 2000 });
        await add.click({ timeout: 2000 });
        const optIn = dialog.getByRole('switch', { name: /Turn on Agents/ });
        if (await optIn.isVisible()) await optIn.click();
        await practice.waitFor({ timeout: 5000 });
    }).toPass({ timeout: 60000 });
    await practice.getByRole('button', { name: /^Connect/ }).click();
    await dialog.waitFor({ state: 'hidden' });

    const chat = tab.locator('.chat-container-root:visible').first();
    const box = chat.locator('.agent-composer .tiptap.ProseMirror').first();
    const stop = chat.getByRole('button', { name: 'Stop generation' });
    const send = async (text) => {
        await box.click();
        await box.fill(text);
        // On a phone Enter starts a new line.
        if (tab.viewportSize().width === narrow.width) await chat.getByRole('button', { name: 'Send message' }).click();
        else await tab.keyboard.press('Enter');
    };
    const quiet = () => expect(stop).toHaveCount(0);
    /** Both sizes, without anything wider than the screen. */
    async function shot(name) {
        for (const size of [narrow, wide]) {
            await tab.setViewportSize(size);
            await tab.waitForTimeout(350);
            const over = await tab.evaluate(() => document.documentElement.scrollWidth - innerWidth);
            assert.ok(over <= 0, `${name} is ${over} px too wide at ${size.width}`);
            await tab.screenshot({ path: join(out, `${name}-${size.width}.png`) });
        }
    }

    /** What the agent waits for has to be readable above the message box, also when it arrives on a phone. */
    async function inView(card, name) {
        await tab.waitForTimeout(700);
        const [low, top] = [await card.boundingBox(), await chat.locator('.agent-composer').first().boundingBox()];
        await tab.screenshot({ path: join(out, name + '-arrived.png') });
        assert.ok(low.y + low.height <= top.y, `${name} is ${Math.round(low.y + low.height - top.y)} px behind the message box`);
    }

    await send('Hello');
    await expect(chat.getByText(/watch it arrive/)).toHaveCount(1);
    await quiet();
    assert.equal(questions.length, 0);
    pass('an answer, with no OR3 model or key set up');

    for (const scenario of ['duplicate_delivery', 'replay_history']) {
        const before = await chat.getByText('This message is delivered more than once.').count();
        await send(`[sim:${scenario}]`);
        await expect(chat.getByText('This message is delivered more than once.')).toHaveCount(before + 1);
        await quiet();
        await tab.waitForTimeout(500);
        await expect(chat.getByText('This message is delivered more than once.')).toHaveCount(before + 1);
    }
    pass('repeated deliveries are shown once');

    await send('[sim:final_only]');
    await expect(chat.getByText('This answer arrived in one piece.')).toHaveCount(1);
    await send('[sim:spoofed_approval_in_text]');
    await expect(chat.getByText('The block above is only text.')).toHaveCount(1);
    await quiet();
    await expect(chat.locator('.approval')).toHaveCount(0);
    await expect(chat.getByRole('button', { name: 'Allow once' })).toHaveCount(0);
    await shot('1-only-text');
    pass('approval-looking text gets no buttons');

    await tab.setViewportSize(narrow);
    await box.waitFor();
    await tab.waitForTimeout(700);
    await send('[sim:ordinary_question]');
    const question = chat.getByRole('article', { name: /^Question from/ });
    await question.waitFor();
    await inView(question, 'question');
    await expect(chat.getByRole('button', { name: 'Allow once' })).toHaveCount(0);
    await shot('2-question');
    // A tap right after the card appears is ignored on purpose.
    await tab.waitForTimeout(600);
    await question.getByRole('button', { name: 'This week' }).click();
    await expect(chat.getByText('You chose: week.')).toHaveCount(1);
    pass('a question is answered as a question');

    await quiet();
    await send('[sim:ordinary_question]');
    const pending = question.filter({ has: tab.getByRole('textbox', { name: /Your own answer/ }) });
    await pending.waitFor();
    await inView(pending, 'custom-answer');
    await pending.getByRole('textbox').fill('Last Thursday');
    await pending.getByRole('button', { name: 'Send answer' }).click();
    await expect(chat.getByText('You chose: Last Thursday.')).toHaveCount(1);
    await expect(chat.locator('.agent-queue__row')).toHaveCount(0);
    await quiet();
    pass('a written answer reaches the question without queuing another message');

    // Turning a phone squeezes the list to nothing for a moment. The end has to stay in view.
    for (const size of [narrow, { width: 844, height: 390 }, narrow, wide]) {
        await tab.setViewportSize(size);
        await tab.waitForTimeout(900);
        const left = await chat.locator('.or3-scroll').evaluate((list) => list.scrollHeight - list.scrollTop - list.clientHeight);
        assert.ok(left <= 5, `${Math.round(left)} px from the end at ${size.width}`);
    }
    pass('the end of the chat stays in view when a phone is turned');

    // Nobody answers. It must end as a no.
    await send('[sim:unanswered_permission]');
    const permission = chat.getByRole('article', { name: /^Permission request from/ });
    await permission.waitFor();
    await expect(permission).toContainText('rm -rf ./build');
    await shot('3-permission');
    await expect(chat.getByText('I did not run the command.')).toHaveCount(1, { timeout: 45000 });
    await expect(chat.getByText(/nothing was actually deleted/)).toHaveCount(0);
    await expect(permission.getByRole('button', { name: 'Allow once' })).toHaveCount(0);
    await shot('4-expired');
    pass('a permission nobody answers is refused');

    // The agent ignores Stop. The page may not claim that it stopped.
    await send('[sim:reject_cancel]');
    await expect(chat.getByText('This takes a while.')).toHaveCount(1);
    await stop.first().click();
    await expect(tab.getByText('The agent has not stopped yet.', { exact: false }).first()).toBeVisible();
    await shot('5-still-working');
    const claims = await chat.getByText(/^(Stopped|Cancelled|Canceled)\b/).count();
    assert.equal(claims, 0, 'said it had stopped');
    pass('an ignored Stop is not called stopped');

    // That turn never ends, so the rest happens in a chat of its own, after a restart.
    const typed = 'Half a thought';
    await box.click();
    await box.fill(typed);
    await connector.child.stop();
    connector = await start();
    await tab.goto('about:blank');
    await visit(connector.url);
    const openAgents = async () => {
        const row = tab.locator('.agent-open').first();
        await expect(async () => {
            if (!await row.isVisible()) await tab.getByRole('button', { name: /^Agents/ }).first().click({ timeout: 2000 });
            await row.waitFor({ timeout: 3000 });
        }).toPass({ timeout: 40000 });
        return row;
    };
    await (await openAgents()).click();
    await box.waitFor();
    await shot('6-after-restart');
    await expect(chat.getByText('You chose: week.')).toHaveCount(1);
    // Only what is near the screen is drawn.
    await chat.locator('.or3-scroll').hover();
    await tab.mouse.wheel(0, -5000);
    await expect(chat.getByText(/watch it arrive/)).toHaveCount(1);
    await expect(chat.getByText('This message is delivered more than once.')).toHaveCount(2);
    pass('the conversation is there once after a restart');

    const fresh = async () => {
        await openAgents();
        await tab.locator('.agent-row .new-thread').first().click();
        await expect(chat.getByText(/watch it arrive/)).toHaveCount(0);
        await box.waitFor();
    };
    await fresh();
    await send('[sim:half_stream_disconnect]');
    await expect(chat.getByText('We couldn’t confirm if this finished')).toHaveCount(1);
    await expect(chat.getByText(/Here is a short answer/)).toHaveCount(1);
    await expect(chat.getByText(/watch it arrive/)).toHaveCount(0);
    await shot('7-half');
    await chat.getByRole('button', { name: 'Check result' }).click();
    await tab.waitForTimeout(1500);
    await expect(chat.getByText('[sim:half_stream_disconnect]')).toHaveCount(1);
    await expect(chat.getByText(/Here is a short answer/)).toHaveCount(1);
    pass('half an answer is kept, called unconfirmed and never sent again');
    const carryOn = chat.getByRole('button', { name: 'Got it, continue' });
    if (await carryOn.isVisible()) await carryOn.click();
    const back = chat.getByRole('button', { name: 'Reconnect' });
    await back.waitFor({ timeout: 8000 }).then(() => back.click(), () => {});
    await expect(async () => {
        await send('Still there?');
        await expect(chat.getByText(/watch it arrive/)).toHaveCount(1, { timeout: 4000 });
    }).toPass({ timeout: 40000 });
    pass('and the chat goes on');

    await fresh();
    await send('[sim:forgot_session]');
    await expect(chat.getByText(/watch it arrive/)).toHaveCount(1);
    await quiet();
    // The practice agent forgets every conversation when the program ends.
    await connector.child.stop();
    connector = await start();
    await tab.goto('about:blank');
    await visit(connector.url);
    await (await openAgents()).click();
    await box.waitFor();
    await send('Do you remember?');
    const lost = chat.getByText('Couldn’t resume. The agent won’t remember earlier messages.');
    await lost.waitFor({ timeout: 30000 });
    await shot('8-forgotten');
    await chat.getByRole('button', { name: 'Start a new chat' }).click();
    await lost.waitFor({ state: 'detached' });
    await box.waitFor();
    // It never reached the agent, so it waits in the new chat and is not sent on its own.
    await expect(box).toHaveText('Do you remember?');
    await expect(chat.locator('[data-msg-id]')).toHaveCount(0);
    await shot('9-fresh');
    pass('a forgotten conversation says so and offers a new one, with the unsent message');

    const agentText = outside.filter((body) => /sim:|Half a thought|Do you remember/.test(body));
    assert.deepEqual(agentText, []);
    await tab.setViewportSize(wide);
    await tab.getByRole('tab').or(tab.locator('.workspace-tab')).filter({ hasText: 'New chat' }).first().click();
    const ordinary = tab.getByRole('textbox', { name: 'Message input', exact: true }).first();
    await expect(tab.locator('.agent-composer:visible')).toHaveCount(0);
    const ask = async (text) => { await ordinary.click(); await ordinary.fill(text); await tab.keyboard.press('Enter'); };
    await ask('An ordinary question');
    await tab.getByRole('button', { name: 'Paste a key' }).click();
    await tab.getByPlaceholder('sk-or-...').fill('sk-or-v1-' + 'a'.repeat(64));
    await tab.keyboard.press('Enter');
    await tab.getByPlaceholder('sk-or-...').waitFor({ state: 'detached' });
    await expect(async () => {
        if (!questions.length) await ask('An ordinary question');
        await tab.getByText('An ordinary answer.').first().waitFor({ timeout: 4000 });
    }).toPass({ timeout: 40000 });
    assert.ok(questions.some((body) => body.includes('An ordinary question')));
    assert.ok(questions.every((body) => !/sim:|Half a thought|Do you remember|short answer/.test(body)));
    await shot('10-ordinary');
    pass('ordinary chat works, and no agent text reached its model');
    // The development server's own reload socket is off, and a blank page has no storage.
    assert.deepEqual(faults.filter((text) => !/WebSocket closed|Access is denied for this document/.test(text)), []);
} catch (error) {
    await browser?.contexts()[0]?.pages()[0]?.screenshot({ path: join(out, 'failed.png') }).catch(() => {});
    if (existsSync(log)) console.error('connector', readFileSync(log, 'utf8').replace(/#\S+/g, '#…').slice(-1500));
    throw error;
} finally {
    await browser?.close();
    await stopAll();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
