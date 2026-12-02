import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { chromium } from 'playwright';

// Run against one or two local production servers. A fresh browser context
// per send keeps the test credential and conversations out of existing profiles.
const [portsArgument, repeatsArgument = '5'] = process.argv.slice(2);
const ports = portsArgument?.split(',').map(Number) ?? [];
const repeats = Number(repeatsArgument);
assert.ok(ports.length >= 1 && ports.length <= 2 && ports.every(port => Number.isInteger(port) && port > 0 && port <= 65535),
    'Pass one or two loopback ports, for example 46251,46252');
assert.ok(Number.isSafeInteger(repeats) && repeats > 0, 'Pass a positive number of repetitions');
const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../../output/playwright/runtime-audit');
mkdirSync(dir, { recursive: true });
const key = process.env.OPENROUTER_API_KEY || (process.env.OR3_LIVE_ENV_PATH
    && parseEnv(readFileSync(process.env.OR3_LIVE_ENV_PATH, 'utf8')).OPENROUTER_API_KEY);
assert.ok(key, 'Set OPENROUTER_API_KEY or point OR3_LIVE_ENV_PATH to a local env file');
const response = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(30_000) });
assert.equal(response.status, 200, 'OpenRouter catalog unavailable');
const { data: catalog } = await response.json();
const models = ['~openai/gpt-luna-latest', '~deepseek/deepseek-flash-latest', '~anthropic/claude-haiku-latest'];
for (const id of models) assert.ok(catalog.some(model => model.id === id), 'Missing OpenRouter alias ' + id);
const output = join(dir, 'openrouter-visible-' + new Date().toISOString().replaceAll(':', '-') + '.json');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const rows = [];
try {
    for (let round = 0; round < repeats; round++) {
        for (const model of models) {
            const order = [...ports];
            if ((round + models.indexOf(model)) % 2) order.reverse();
            for (const port of order) {
                const origin = 'http://127.0.0.1:' + port;
                const ctx = await browser.newContext({ serviceWorkers: 'block' });
                try {
                    const page = await ctx.newPage();
                    page.setDefaultTimeout(15_000);
                    await page.addInitScript(() => {
                        const timing = window.auditTimings = { click: 0, text: 0, firstData: 0, generation: null, finish: null };
                        const fetchOriginal = window.fetch.bind(window);
                        window.fetch = async (...args) => {
                            const response = await fetchOriginal(...args);
                            if (new URL(response.url, location.href).pathname === '/api/openrouter/stream' && response.ok) {
                                const copy = response.clone();
                                void (async () => {
                                    const reader = copy.body.pipeThrough(new TextDecoderStream()).getReader();
                                    let tail = '';
                                    while (true) {
                                        const { done, value } = await reader.read();
                                        if (done) break;
                                        const lines = (tail + value).split('\n');
                                        tail = lines.pop();
                                        for (const line of lines) {
                                            if (!line.startsWith('data:') || line.includes('[DONE]')) continue;
                                            const chunk = JSON.parse(line.slice(5));
                                            if (chunk.id?.startsWith('gen-') && chunk.model) timing.generation = { id: chunk.id, model: chunk.model };
                                            const choice = chunk.choices?.[0];
                                            if (!timing.firstData && choice?.delta?.content?.trim()) timing.firstData = performance.now();
                                            if (choice?.finish_reason) timing.finish = choice.finish_reason;
                                        }
                                    }
                                })();
                            }
                            return response;
                        };
                        addEventListener('click', event => {
                            if (event.target.closest('button')?.getAttribute('aria-label') === 'Send message')
                                timing.click = performance.now();
                        }, true);
                        const observer = new MutationObserver(() => {
                            if (!timing.click || timing.text) return;
                            const answer = document.querySelector('.cm-markdown-assistant');
                            if (!answer?.innerText.trim() || !answer.checkVisibility()) return;
                            timing.text = performance.now();
                            observer.disconnect();
                        });
                        observer.observe(document, { characterData: true, childList: true, subtree: true });
                    });
                    await page.goto(origin + '/chat');
                    await page.waitForFunction(() => window.__OR3_APP_INIT_FIRED__);
                    await page.getByRole('button', { name: 'Use an existing API key' }).click();
                    await page.getByLabel('OpenRouter API key', { exact: true }).fill(key);
                    await page.getByRole('button', { name: 'Save', exact: true }).click();
                    await page.getByRole('button', { name: 'Use an existing API key' }).waitFor({ state: 'hidden' });
                    await page.evaluate(data => localStorage.setItem('openrouter_model_catalog_v1',
                        JSON.stringify({ data, fetchedAt: Date.now() })), catalog);
                    await page.reload();
                    const welcome = page.getByRole('button', { name: 'Dismiss welcome' });
                    if (await welcome.isVisible()) await welcome.click();
                    await page.getByRole('button', { name: 'Settings', exact: true }).click();
                    await page.getByRole('button', { name: /^Model catalog/ }).click();
                    const dialog = page.getByRole('dialog', { name: 'Model catalog', exact: true });
                    await dialog.getByLabel('Search models').fill(model);
                    const card = dialog.locator('[data-model-id="' + model + '"]');
                    await card.getByRole('button', { name: 'Use model', exact: true }).click();
                    const close = page.getByRole('button', { name: 'Close chat settings', exact: true });
                    if (await close.isVisible()) await close.click();
                    await page.getByRole('textbox', { name: 'Message input' }).fill('What is two plus two? Answer with one word.');
                    const [response] = await Promise.all([
                        page.waitForResponse(r => new URL(r.url()).pathname === '/api/openrouter/stream', { timeout: 60_000 }),
                        page.getByRole('button', { name: 'Send message', exact: true }).click(),
                    ]);
                    assert.equal(response.status(), 200);
                    await page.waitForFunction(() => window.auditTimings.text > 0, undefined, { timeout: 60_000 });
                    await page.waitForFunction(() => window.auditTimings.finish, undefined, { timeout: 60_000 });
                    const timing = await page.evaluate(() => window.auditTimings);
                    const generation = timing.generation;
                    assert.ok(generation, 'OpenRouter generation ID and served model required');
                    assert.equal(timing.finish, 'stop');
                    const answer = await page.locator('.cm-markdown-assistant').last().innerText();
                    assert.match(answer, /four|4/i);
                    const requestedModel = response.request().postDataJSON()?.model;
                    assert.equal(requestedModel, model);
                    const visibleMs = timing.text - timing.click;
                    const row = { round: round + 1, port: port, requestedModel, resolvedModel: generation.model,
                        generationId: generation.id, status: response.status(), visibleMs, streamTextMs: timing.firstData - timing.click, finishReason: timing.finish };
                    rows.push(row);
                    writeFileSync(output, JSON.stringify(rows, null, 2) + '\n');
                    console.log(JSON.stringify(row));
                } finally {
                    await ctx.close();
                }
            }
        }
    }
} catch (error) {
    console.error(String(error).replaceAll(key, '[redacted]'));
    process.exitCode = 1;
} finally {
    await browser.close();
    if (rows.length) console.log('Receipts written to', output);
}
