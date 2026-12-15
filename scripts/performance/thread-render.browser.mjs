// Start bun run dev, then node scripts/performance/thread-render.browser.mjs [port] [--type] [--profile].
// --profile reports the interval from first to last full-history IDB read.
// It includes overlapping Dexie/JS work and excludes the limited tail query.
// With --type, click into each long chat immediately and try Enter during loading.
// Measure a real sidebar click through the first paint of the newest reply.
// Use a fresh local profile, distinct threads per sample and a warm renderer.
import { chromium } from 'playwright';

const port = Number(process.argv[2] ?? 3000);
const testTyping = process.argv.includes('--type');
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
    const sizes = [10, 100, 10000, 10000, 10000, 10000, 10000];
    if (testTyping) sizes.push(30000, 30000, 30000, 30000, 30000);
    await page.evaluate(async sizes => {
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
    }, sizes);
    const profile = process.argv.includes('--profile');
    if (profile) await page.evaluate(() => {
        // Instrument this isolated benchmark page only. Do not touch the
        // result here: reading it would force IndexedDB deserialization.
        const getAll = IDBIndex.prototype.getAll;
        IDBIndex.prototype.getAll = function (...args) {
            const request = getAll.apply(this, args);
            const span = window.historyRead;
            const range = args[0]?.query ?? args[0];
            if (span && this.name === '[thread_id+index]' && range?.lower?.[0] === span.id
                && !args[1] && !args[0]?.count) {
                span.first ??= performance.now() - span.start;
                span.reads++;
                if (range.lower[1] === -Infinity) span.starts++;
                request.addEventListener('success', () => {
                    span.last = performance.now() - span.start;
                }, { once: true });
            }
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
                window.historyRead = { id, start, reads: 0, starts: 0 };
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
                    const span = window.historyRead;
                    if (span?.last) {
                        timing.reads = span.reads;
                        timing.historyPasses = span.starts;
                        timing.beforeRead = span.first;
                        timing.readSpan = span.last - span.first;
                        timing.afterRead = timing.full - span.last;
                    }
                    window.historyRead = undefined;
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
        } catch (error) {
            console.error(await page.evaluate(() => [window.renderTiming, document.body.innerText.slice(-650)]));
            throw error;
        }
        const result = await page.evaluate(() => window.renderTiming);
        samples.push({ size, ...result });
        console.log(samples.at(-1));
        await page.waitForTimeout(750);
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
    if (errors.length) throw new AggregateError(errors, 'Page errors during the benchmark');
    for (const size of new Set(sizes.filter(size => size >= 10000))) {
        const long = samples.filter(sample => sample.size === size);
        const median = key => long.map(sample => sample[key]).sort((a, b) => a - b)[Math.floor(long.length / 2)];
        if (profile && long.some(sample => !sample.reads)) throw Error('Missing IndexedDB read timing');
        if (profile && long.some(sample => sample.historyPasses !== 1))
            throw Error('Expected one complete history pass for each settled thread');
        console.log(size + ' rows, median ms (' + long.length + ' runs)', {
            firstPaint: median('paint'),
            ...(testTyping ? { firstInput: median('firstInput') } : {}),
            ...(profile ? { beforeRead: median('beforeRead'), readSpan: median('readSpan'), afterRead: median('afterRead') } : {}),
            fullHistory: median('full'),
        });
    }
} finally {
    await browser.close();
}
