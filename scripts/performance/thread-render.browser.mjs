// Start bun run dev, then node scripts/performance/thread-render.browser.mjs [port] [--type] [--profile].
// --profile seeds model metadata and measures pane and later context reads.
// --check-preview holds pane reads to exercise navigation and actions in a preview.
// With --type, click into each long chat immediately and try Enter during loading.
// Measure a real sidebar click through the first paint of the newest reply.
// Use a fresh local profile, distinct threads per sample and a warm renderer.
import { chromium } from 'playwright';

const port = Number(process.argv[2] ?? 3000);
const testTyping = process.argv.includes('--type');
const profile = process.argv.includes('--profile');
const check = process.argv.includes('--check-preview');
const browser = await chromium.launch();
try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const origin = `http://127.0.0.1:${port}`;
    await page.route('**/*', route => new URL(route.request().url()).origin === origin
        ? route.continue() : route.abort());
    const errors = [];
    page.on('pageerror', error => errors.push(error));
    await page.goto(origin + '/chat?welcome=1');
    await page.waitForFunction(() => window.__OR3_APP_INIT_FIRED__);
    await page.getByRole('button', { name: 'Dismiss welcome' }).click();
    const sizes = check ? [10, 200, 200, 200] : [10, 100, 10000, 10000, 10000, 10000, 10000];
    if (!check && testTyping) sizes.push(30000, 30000, 30000, 30000, 30000);
    await page.evaluate(async ({ sizes, withModel }) => {
        const db = (await import('/_nuxt/db/client.ts')).getDb();
        const now = Math.floor(Date.now() / 1000);
        const threads = [];
        for (const [n, size] of sizes.entries()) {
            const id = 'render-' + n;
            const common = { created_at: now, updated_at: now, deleted: false, clock: 1 };
            threads.push({ ...common, id, title: 'Benchmark chat ' + n, last_message_at: now + n,
                updated_at: now + n, forked: false, pinned: false, status: 'ready', project_id: null });
            const rows = Array.from({length: size}, (_, i) => ({
                ...common, id: id + '-' + i, thread_id: id, index: 1000 * (i + 1),
                role: i % 2 ? 'assistant' : 'user',
                data: { content: 'Message ' + i + ' in ' + id + '. ' + 'This is sample chat text for a rendering benchmark. '.repeat(i % 2 ? 10 : 1) },
            }));
            for (let i = 0; i < size; i += 1000) await db.messages.bulkPut(rows.slice(i, i + 1000));
        }
        await db.threads.bulkPut(threads);
        if (withModel) {
            const { setKvByName } = await import('/_nuxt/db/kv.ts');
            const model = { id: 'fixture/benchmark', name: 'Local benchmark', context_length: 1000000 };
            await setKvByName('favorite_models', JSON.stringify([model]), db);
            for (const { id } of threads) {
                await setKvByName('chat-model:' + id, JSON.stringify({ model: model.id, variant: 'off' }), db);
            }
        }
    }, { sizes, withModel: profile || check });
    if (check) {
        const { checkPreview } = await import('./thread-preview.mjs');
        await checkPreview(page);
    } else await measure(page, sizes);
    if (errors.length) throw new AggregateError(errors, 'Page errors during the benchmark');
} finally {
    await browser.close();
}

async function measure(page, sizes) {
    if (profile) await page.evaluate(async () => {
        const messageStore = (await import('/_nuxt/db/client.ts')).getDb().messages.name;
        // Only profile the isolated fixture. Reading result.length on success
        // includes deserialization in these timings. Dexie consumes the same array.
        const getAll = IDBIndex.prototype.getAll;
        IDBIndex.prototype.getAll = function (...args) {
            const request = getAll.apply(this, args);
            const span = window.historyRead;
            const range = args[0]?.query ?? args[0];
            if (!span || this.objectStore.name !== messageStore) return request;
            const ordered = this.name === '[thread_id+index]' && range?.lower?.[0] === span.id;
            const context = this.name === 'thread_id' && (range?.lower ?? range) === span.id;
            if (!ordered && !context) return request;
            const limited = args[1] || args[0]?.count;
            if (context) {
                span.contextReads++;
                if (window.__or3MultiPaneApi.panes.value[0].threadId !== span.id) span.earlyContext++;
            } else if (!limited) {
                span.first ??= performance.now() - span.start;
                span.reads++;
                if (range.lower[1] === -Infinity) span.starts++;
            }
            request.addEventListener('success', () => {
                const count = request.result.length;
                if (context) {
                    span.contextRows += count;
                    span.contextReadEnd = performance.now() - span.start;
                } else if (limited) {
                    if (limited === 33) span.previewRows += count;
                } else {
                    span.paneRows += count;
                    span.last = performance.now() - span.start;
                }
            }, { once: true });
            return request;
        };
    });
    const samples = [];
    for (const [n, size] of sizes.entries()) {
        const item = page.getByRole('complementary', { name: 'Navigation' }).getByText('Benchmark chat ' + n, { exact: true });
        await item.waitFor();
        const type = testTyping && size >= 10000;
        await page.evaluate(({ n, size, type }) => {
            const id = 'render-' + n;
            const target = id + '-' + (size - 1);
            let start;
            const timing = window.renderTiming = {};
            document.addEventListener('click', () => {
                start = performance.now();
                window.historyRead = {
                    id, start, reads: 0, starts: 0, previewRows: 0, paneRows: 0,
                    contextReads: 0, contextRows: 0, earlyContext: 0,
                };
            }, { once: true, capture: true });
            if (type) {
                const editor = '[contenteditable=true]';
                const pane = () => window.__or3MultiPaneApi.panes.value[0];
                const onInput = event => {
                    if (!event.target.matches(editor)) return;
                    timing.firstInput = performance.now() - start;
                    document.removeEventListener('input', onInput, true);
                };
                const onEnter = event => {
                    if (event.key !== 'Enter' || !event.target.matches(editor)) return;
                    const button = event.target.closest('main').querySelector('.chat-input-send-btn');
                    timing.enterBlocked = pane().historyPreview?.threadId === id && button?.disabled;
                    document.removeEventListener('keydown', onEnter, true);
                };
                document.addEventListener('input', onInput, true);
                document.addEventListener('keydown', onEnter, true);
            }
            const observer = new PerformanceObserver(list => {
                for (const entry of list.getEntries()) {
                    if (entry.identifier === target && entry.renderTime >= start && entry.intersectionRect.height > 0) {
                        timing.paint = entry.renderTime - start;
                        observer.disconnect();
                        break;
                    }
                }
            });
            observer.observe({ type: 'element' });
            const mutations = new MutationObserver(() => {
                const row = document.querySelector('[data-msg-id="' + target + '"]');
                if (!row || !row.textContent.includes('Message ' + (size - 1))) return;
                const text = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
                while (text.nextNode()) {
                    if (!text.currentNode.textContent.includes('Message ' + (size - 1))) continue;
                    text.currentNode.parentElement.setAttribute('elementtiming', target);
                    timing.dom = performance.now() - start;
                    mutations.disconnect();
                    break;
                }
            });
            mutations.observe(document.body, { childList: true, subtree: true, characterData: true });
            function frame() {
                const pane = window.__or3MultiPaneApi.panes.value[0];
                if (pane.threadId === id && pane.messages.length === size) {
                    timing.full = performance.now() - start;
                    if (pane.messages.some((row, i) => row.id !== id + '-' + i))
                        throw Error('Incomplete or reordered pane history');
                } else requestAnimationFrame(frame);
            }
            requestAnimationFrame(frame);
        }, { n, size, type });
        await item.click();
        const editor = page.locator('.workspace-pane-cached-view:not(.workspace-pane-cached-hidden) main.chat-container-root [contenteditable=true]').first();
        if (type) {
            await page.waitForFunction(() => window.renderTiming.dom);
            const box = await editor.boundingBox();
            if (!box) throw Error('Composer missing during preview');
            // Avoid locator.click() waiting until the preview has already finished.
            await page.mouse.click(box.x + 20, box.y + box.height / 2);
            await page.keyboard.type('quick');
            await page.keyboard.press('Enter');
        }
        try {
            await page.waitForFunction(() => window.renderTiming.paint && window.renderTiming.full, null, { timeout: 12000 });
            if (profile && size >= 10000)
                await page.waitForFunction(() => window.historyRead.contextReadEnd, null, { timeout: 15000 });
        } catch (error) {
            console.error(await page.evaluate(() => [window.renderTiming, window.historyRead, document.body.innerText.slice(-650)]));
            throw error;
        }
        // Keep observing beyond handoff and the debounced context projection.
        await page.waitForTimeout(750);
        const result = await page.evaluate(() => {
            const timing = window.renderTiming;
            const span = window.historyRead;
            window.historyRead = undefined;
            if (!span.last) return timing;
            return {
                ...timing, reads: span.reads, historyPasses: span.starts,
                // A warmup can do more work after handoff, outside the critical path.
                ...(span.last <= timing.full ? {
                    beforeRead: span.first, readSpan: span.last - span.first,
                    afterRead: timing.full - span.last,
                } : {}),
                previewRows: span.previewRows,
                paneRows: span.paneRows, contextRows: span.contextRows,
                contextReads: span.contextReads, earlyContext: span.earlyContext,
                contextReadEnd: span.contextReadEnd,
            };
        });
        samples.push({ size, ...result });
        console.log(samples.at(-1));
        if (type) {
            if (!(result.firstInput < result.full) || !result.enterBlocked)
                throw Error('Did not exercise typing and blocked Enter during history load');
            if (await editor.textContent() !== 'quick' || !await editor.evaluate(el => el === document.activeElement))
                throw Error('Lost the draft or editor focus during history load');
            const send = page.locator('.workspace-pane-cached-view:not(.workspace-pane-cached-hidden) .chat-input-send-btn');
            if (!await send.isEnabled()) throw Error('Send stayed disabled after history loaded');
        }
        const newest = page.locator(`[data-msg-id="render-${n}-${size - 1}"]`);
        const visible = await newest.evaluate(row => {
            const list = row.closest('.or3-scroll');
            if (!list || row.closest('[inert]')) return false;
            const bounds = row.getBoundingClientRect();
            const viewport = list.getBoundingClientRect();
            return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
        });
        if (!visible) throw Error('Latest reply disappeared after loading history');
        if (n === sizes.length - 1) {
            await newest.evaluate(row => { row.closest('.or3-scroll').scrollTop = 0; });
            await page.locator(`[data-msg-id="render-${n}-0"]`).waitFor({ state: 'visible', timeout: 5000 });
        }
    }
    for (const size of new Set(sizes.filter(size => size >= 10000))) {
        const long = samples.filter(sample => sample.size === size);
        const median = key => long.map(sample => sample[key]).sort((a, b) => a - b)[Math.floor(long.length / 2)];
        if (profile && long.some(sample => !sample.reads || sample.readSpan === undefined)) throw Error('Missing IndexedDB read timing');
        if (profile && long.some(sample => sample.historyPasses !== 1 || sample.paneRows !== size || sample.previewRows !== 33))
            throw Error('Expected one complete history pass for each settled thread');
        if (profile && long.some(sample => sample.contextReads !== 1 || sample.contextRows !== size || sample.earlyContext))
            throw Error('Expected one context projection after handoff per thread');
        if (profile) console.log('Median rows read', {
            preview: median('previewRows'), pane: median('paneRows'), context: median('contextRows'),
        });
        console.log(size + ' rows, median ms (' + long.length + ' runs)', {
            firstPaint: median('paint'),
            ...(testTyping ? { firstInput: median('firstInput') } : {}),
            ...(profile ? { beforeRead: median('beforeRead'), readSpan: median('readSpan'), afterRead: median('afterRead'), contextReadEnd: median('contextReadEnd') } : {}),
            fullHistory: median('full'),
        });
    }
}
