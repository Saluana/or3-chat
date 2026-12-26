import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { expect, test, type CDPSession, type Page } from '@playwright/test';

test.skip(
    process.env.OR3_E2E_PERFORMANCE !== 'true',
    'Frontend responsiveness benchmark requires OR3_E2E_PERFORMANCE=true'
);

type TraceEvent = {
    name: string;
    ph?: string;
    dur?: number;
    ts?: number;
    args?: { data?: Record<string, unknown> };
};

type TraceSummary = {
    layoutCount: number;
    styleRecalcCount: number;
    paintCount: number;
    layoutMs: number;
    styleMs: number;
    paintMs: number;
    scriptMs: number;
    totalMainThreadMs: number;
};

type PerfReport = {
    generatedAt: string;
    tabDragDesktop?: Record<string, unknown>;
    largeChatSwitchDesktop?: Record<string, unknown>;
    streamingDesktop?: Record<string, unknown>;
    mobileThemes?: Record<string, Record<string, unknown>>;
    documentSwitchFlash?: Record<string, unknown>;
};

const reportPath = resolve(
    process.env.OR3_PERF_REPORT_PATH || 'test-results/frontend-perf/report.json'
);
const sharedReport: PerfReport = {
    generatedAt: new Date().toISOString(),
};

function saveReport() {
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, JSON.stringify(sharedReport, null, 2));
}

function summarizeTrace(events: TraceEvent[]): TraceSummary {
    let layoutCount = 0;
    let styleRecalcCount = 0;
    let paintCount = 0;
    let layoutUs = 0;
    let styleUs = 0;
    let paintUs = 0;
    let scriptUs = 0;

    for (const ev of events) {
        const dur = typeof ev.dur === 'number' ? ev.dur : 0;
        if (ev.name === 'Layout') {
            layoutCount++;
            layoutUs += dur;
        } else if (ev.name === 'UpdateLayoutTree' || ev.name === 'RecalculateStyles') {
            styleRecalcCount++;
            styleUs += dur;
        } else if (ev.name === 'Paint' || ev.name === 'CompositeLayers') {
            if (ev.name === 'Paint') paintCount++;
            paintUs += dur;
        } else if (
            ev.name === 'FunctionCall' ||
            ev.name === 'EvaluateScript' ||
            ev.name === 'FireAnimationFrame' ||
            ev.name === 'EventDispatch' ||
            ev.name === 'TimerFire' ||
            ev.name === 'MinorGC' ||
            ev.name === 'MajorGC'
        ) {
            scriptUs += dur;
        }
    }

    const round = (us: number) => Math.round((us / 1000) * 100) / 100;
    const layoutMs = round(layoutUs);
    const styleMs = round(styleUs);
    const paintMs = round(paintUs);
    const scriptMs = round(scriptUs);
    return {
        layoutCount,
        styleRecalcCount,
        paintCount,
        layoutMs,
        styleMs,
        paintMs,
        scriptMs,
        totalMainThreadMs: Math.round((layoutMs + styleMs + paintMs + scriptMs) * 100) / 100,
    };
}

async function withTrace<T>(
    cdp: CDPSession,
    fn: () => Promise<T>,
    profileLabel?: string
): Promise<{ result: T; trace: TraceSummary; topFunctions?: Array<{ name: string; url: string; selfMs: number }> }> {
    const profileCpu = process.env.OR3_PERF_PROFILE === '1' && Boolean(profileLabel);
    if (profileCpu) {
        await cdp.send('Profiler.enable');
        await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
        await cdp.send('Profiler.start');
    }
    await cdp.send('Tracing.start', {
        categories: 'devtools.timeline',
        transferMode: 'ReturnAsStream',
    });
    let ended = false;
    try {
        const result = await fn();
        let topFunctions: Array<{ name: string; url: string; selfMs: number }> | undefined;
        if (profileCpu) {
            const { profile } = await cdp.send('Profiler.stop') as {
                profile: {
                    nodes: Array<{ id: number; callFrame: { functionName: string; url: string; lineNumber: number } }>;
                    samples?: number[];
                    timeDeltas?: number[];
                };
            };
            await cdp.send('Profiler.disable').catch(() => {});
            const nodeMap = new Map(profile.nodes.map((n) => [n.id, n.callFrame]));
            const totals = new Map<string, { name: string; url: string; us: number }>();
            const samples = profile.samples ?? [];
            const deltas = profile.timeDeltas ?? [];
            for (let i = 0; i < samples.length; i++) {
                const cf = nodeMap.get(samples[i]!);
                if (!cf) continue;
                const name = cf.functionName || '(anonymous)';
                if (name === '(idle)' || name === '(program)') continue;
                const shortUrl = cf.url ? `${cf.url.split('/').slice(-2).join('/')}:${cf.lineNumber + 1}` : 'native';
                const key = `${name}@${shortUrl}`;
                const entry = totals.get(key) ?? { name, url: shortUrl, us: 0 };
                entry.us += deltas[i] ?? 0;
                totals.set(key, entry);
            }
            topFunctions = [...totals.values()]
                .sort((a, b) => b.us - a.us)
                .slice(0, 15)
                .map((e) => ({ name: e.name, url: e.url, selfMs: Math.round((e.us / 1000) * 100) / 100 }));
            console.log(`[CPU PROFILE ${profileLabel}]:`, JSON.stringify(topFunctions));
        }
        const completed = new Promise<{ stream?: string }>((resolve) =>
            cdp.once('Tracing.tracingComplete', resolve)
        );
        await cdp.send('Tracing.end');
        ended = true;
        const { stream } = await completed;
        if (!stream) throw new Error('Chrome ended tracing without returning a data stream');
        let raw = '';
        for (;;) {
            const chunk = await cdp.send('IO.read', { handle: stream });
            raw += chunk.data;
            if (chunk.eof) break;
        }
        await cdp.send('IO.close', { handle: stream });
        const parsed = JSON.parse(raw) as { traceEvents: TraceEvent[] };
        return { result, trace: summarizeTrace(parsed.traceEvents), topFunctions };
    } finally {
        if (!ended) await cdp.send('Tracing.end').catch(() => {});
    }
}

function percentile(values: number[], p: number): number {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return Math.round((sorted[idx] ?? 0) * 100) / 100;
}

async function startFrameSampler(page: Page) {
    await page.evaluate(() => {
        const w = window as unknown as {
            __perfFrames?: number[];
            __perfStop?: boolean;
        };
        w.__perfFrames = [];
        w.__perfStop = false;
        let last = performance.now();
        const tick = (now: number) => {
            w.__perfFrames!.push(now - last);
            last = now;
            if (!w.__perfStop) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
    });
}

async function stopFrameSampler(page: Page) {
    const frames = await page.evaluate(() => {
        const w = window as unknown as {
            __perfFrames?: number[];
            __perfStop?: boolean;
        };
        w.__perfStop = true;
        return w.__perfFrames ?? [];
    });
    // Drop the very first frame delta
    const deltas = frames.slice(1);
    const avg = deltas.length
        ? Math.round((deltas.reduce((a, b) => a + b, 0) / deltas.length) * 100) / 100
        : 0;
    return {
        frameCount: deltas.length,
        avgFrameMs: avg,
        p95FrameMs: percentile(deltas, 95),
        maxFrameMs: deltas.length ? Math.round(Math.max(...deltas) * 100) / 100 : 0,
        droppedOver20ms: deltas.filter((d) => d > 20).length,
        droppedOver50ms: deltas.filter((d) => d > 50).length,
    };
}

function buildLargeAssistantMarkdown(chatIdx: number, msgIdx: number): string {
    return [
        `### Analysis Report #${chatIdx}-${msgIdx}`,
        '',
        `Here is a detailed breakdown of module **${chatIdx}.${msgIdx}** covering layout pipelines, tokenization, and reactive dependency graphs. Every paragraph exercises inline \`code_tokens\`, **emphasis**, and links.`,
        '',
        '| Stage | Baseline (ms) | Target (ms) | Notes | Status |',
        '| --- | ---: | ---: | --- | --- |',
        `| Lexer split ${msgIdx} | ${(12.4 + msgIdx * 0.3).toFixed(1)} | 3.2 | Incremental cache | Pending |`,
        `| Shiki worker ${msgIdx} | ${(48.2 + msgIdx * 0.7).toFixed(1)} | 4.5 | LRU HTML cache | Critical |`,
        `| Table layout ${msgIdx} | ${(19.8 + msgIdx * 0.2).toFixed(1)} | 6.0 | Contain intrinsic | Review |`,
        `| Virtual scroll ${msgIdx} | ${(28.1 + msgIdx * 0.4).toFixed(1)} | 5.5 | Stable heights | Critical |`,
        `| Style recalc ${msgIdx} | ${(16.7 + msgIdx * 0.1).toFixed(1)} | 4.1 | Scope selectors | Pending |`,
        '',
        '```typescript',
        `export function optimizePipeline_${chatIdx}_${msgIdx}(items: ReadonlyArray<{ id: string; score: number }>) {`,
        '    const index = new Map<string, number>();',
        '    for (let i = 0; i < items.length; i++) {',
        '        const entry = items[i];',
        '        if (!entry) continue;',
        '        index.set(entry.id, (index.get(entry.id) ?? 0) + entry.score);',
        '    }',
        '    return Array.from(index.entries())',
        '        .sort((a, b) => b[1] - a[1])',
        '        .map(([id, total]) => ({ id, total, normalized: total / Math.max(1, items.length) }));',
        '}',
        '```',
        '',
        '```python',
        `def compute_metrics_${chatIdx}_${msgIdx}(samples: list[float]) -> dict[str, float]:`,
        '    ordered = sorted(samples)',
        '    n = len(ordered)',
        '    if n == 0:',
        '        return {"p50": 0.0, "p95": 0.0, "max": 0.0}',
        '    return {',
        '        "p50": ordered[n // 2],',
        '        "p95": ordered[min(n - 1, int(n * 0.95))],',
        '        "max": ordered[-1],',
        '    }',
        '```',
    ].join('\n');
}

async function waitForChatReady(page: Page) {
    await page.waitForFunction(
        () => (window as unknown as { __OR3_APP_INIT_FIRED__?: boolean }).__OR3_APP_INIT_FIRED__ === true,
        { timeout: 60_000 }
    );
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible({ timeout: 30_000 });
    const dismiss = page.getByRole('button', { name: 'Dismiss welcome' });
    if (await dismiss.isVisible().catch(() => false)) {
        await dismiss.click();
    }
}

async function seedLargeThreads(page: Page, threadCount: number, messagesPerThread: number) {
    const payload = Array.from({ length: threadCount }, (_, tIdx) => {
        const threadId = `perf-thread-${tIdx + 1}`;
        const title = `Large Architecture Chat ${tIdx + 1}`;
        const messages = Array.from({ length: messagesPerThread }, (_, mIdx) => {
            const isUser = mIdx % 2 === 0;
            return {
                id: `${threadId}-msg-${String(mIdx).padStart(3, '0')}`,
                role: isUser ? 'user' : 'assistant',
                text: isUser
                    ? `Please analyze section ${mIdx + 1} for chat ${tIdx + 1} with comparison tables and TypeScript + Python implementations.`
                    : buildLargeAssistantMarkdown(tIdx + 1, mIdx + 1),
                index: mIdx,
            };
        });
        return { threadId, title, messages };
    });

    await page.evaluate(async (threads) => {
        const dbs = await indexedDB.databases();
        const targetDbInfo = dbs.find((d) => d.name?.startsWith('or3-db'));
        if (!targetDbInfo?.name) throw new Error('Could not find or3-db IndexedDB database');
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open(targetDbInfo.name!);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        try {
            const now = Math.floor(Date.now() / 1000);
            const threadStoreName = db.objectStoreNames.contains('current_threads')
                ? 'current_threads'
                : 'threads';
            const msgStoreName = db.objectStoreNames.contains('current_messages')
                ? 'current_messages'
                : 'messages';
            await new Promise<void>((resolve, reject) => {
                const tx = db.transaction([threadStoreName, msgStoreName], 'readwrite');
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error);
                tx.onerror = () => reject(tx.error);
                const tStore = tx.objectStore(threadStoreName);
                const mStore = tx.objectStore(msgStoreName);
                for (let t = 0; t < threads.length; t++) {
                    const entry = threads[t]!;
                    tStore.put({
                        id: entry.threadId,
                        title: entry.title,
                        created_at: now - (threads.length - t) * 100,
                        updated_at: now - (threads.length - t) * 10,
                        last_message_at: now - (threads.length - t) * 10,
                        deleted: false,
                        pinned: false,
                        status: 'ready',
                        clock: 1,
                    });
                    for (const msg of entry.messages) {
                        mStore.put({
                            id: msg.id,
                            thread_id: entry.threadId,
                            role: msg.role,
                            data: { content: msg.text },
                            index: msg.index,
                            order_key: String(msg.index).padStart(6, '0'),
                            created_at: now - 1000 + msg.index,
                            updated_at: now - 1000 + msg.index,
                            deleted: false,
                            pending: false,
                            clock: 1,
                        });
                    }
                }
            });
        } finally {
            db.close();
        }
    }, payload);

    return payload.map((t) => ({ id: t.threadId, title: t.title }));
}

test.describe.serial('Frontend responsiveness baseline & verification', () => {
    test('1. desktop tab bar drag-and-drop performance (10 tabs)', async ({ page, context }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1280, height: 720 });
        await context.route('**/*', (route) =>
            new URL(route.request().url()).hostname === '127.0.0.1'
                ? route.continue()
                : route.abort('blockedbyclient')
        );
        await page.goto('/chat');
        await waitForChatReady(page);

        // Open 9 more tabs (total 10 tabs)
        const newTabBtn = page.locator('.workspace-tab-new').first();
        await expect(newTabBtn).toBeVisible();
        for (let i = 0; i < 9; i++) {
            await newTabBtn.click();
            await page.waitForTimeout(30);
        }
        const tabWraps = page.locator('.workspace-tab-wrap');
        await expect(tabWraps).toHaveCount(10);

        const cdp = await context.newCDPSession(page);
        try {
            const firstTab = tabWraps.nth(0);
            const box = (await firstTab.boundingBox())!;
            const startX = Math.round(box.x + box.width / 2);
            const startY = Math.round(box.y + box.height / 2);

            await startFrameSampler(page);
            const { trace } = await withTrace(cdp, async () => {
                await page.mouse.move(startX, startY);
                await page.mouse.down();
                // Sweep right across tabs, then back left
                for (let step = 1; step <= 24; step++) {
                    await page.mouse.move(startX + step * 26, startY);
                    await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
                }
                for (let step = 23; step >= 6; step--) {
                    await page.mouse.move(startX + step * 26, startY);
                    await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
                }
                await page.mouse.up();
                // Allow settle animation to finish
                await page.waitForTimeout(250);
            }, 'tabDragDesktop');
            const frames = await stopFrameSampler(page);

            sharedReport.tabDragDesktop = {
                tabCount: 10,
                dragSteps: 42,
                ...frames,
                ...trace,
            };
            saveReport();
            console.log('[PERF] tabDragDesktop:', JSON.stringify(sharedReport.tabDragDesktop));
        } finally {
            await cdp.detach();
        }
    });

    test('2. large chat switching & post-switch render stability (8 chats x 40 msgs)', async ({
        page,
        context,
    }) => {
        test.setTimeout(180_000);
        await page.setViewportSize({ width: 1280, height: 720 });
        await context.route('**/*', (route) =>
            new URL(route.request().url()).hostname === '127.0.0.1'
                ? route.continue()
                : route.abort('blockedbyclient')
        );
        await page.goto('/chat');
        await waitForChatReady(page);
        const threads = await seedLargeThreads(page, 8, 40);

        // Open all 8 threads as workspace tabs via URL navigation or sidebar
        await page.reload();
        await waitForChatReady(page);
        // Open tabs for all 8 chats by navigating directly or using sidebar
        for (let i = 0; i < threads.length; i++) {
            const t = threads[i]!;
            if (i > 0) {
                await page.locator('.workspace-tab-new').first().click();
                await page.waitForTimeout(50);
            }
            // Click thread in sidebar
            const item = page.getByText(t.title, { exact: true }).first();
            await expect(item).toBeVisible({ timeout: 15_000 });
            await item.click();
            await expect(page.locator('.chat-message-container:visible').first()).toBeVisible({ timeout: 15_000 });
            await page.waitForTimeout(200);
        }

        const cdp = await context.newCDPSession(page);
        try {
            // Helper to measure switching to a tab by title
            const measureSwitch = async (title: string) => {
                // Install post-paint mutation tracker + CLS tracker
                await page.evaluate(() => {
                    const w = window as unknown as {
                        __switchStats?: {
                            t0: number;
                            totalMutations: number;
                            lateMutations: number;
                            lateCodeMutations: number;
                            lastMutationMs: number;
                            cls: number;
                        };
                        __switchMo?: MutationObserver;
                        __switchLo?: PerformanceObserver;
                    };
                    w.__switchMo?.disconnect();
                    w.__switchLo?.disconnect();
                    const stats = {
                        t0: performance.now(),
                        totalMutations: 0,
                        lateMutations: 0,
                        lateCodeMutations: 0,
                        lastMutationMs: 0,
                        cls: 0,
                    };
                    w.__switchStats = stats;
                    const target = document.getElementById('main-content') || document.body;
                    w.__switchMo = new MutationObserver((records) => {
                        const dt = performance.now() - stats.t0;
                        stats.totalMutations += records.length;
                        if (dt > 50) {
                            stats.lateMutations += records.length;
                            for (const rec of records) {
                                const el =
                                    rec.target instanceof Element
                                        ? rec.target
                                        : rec.target.parentElement;
                                if (el?.closest('[data-streamdown="code-body"], [data-streamdown="code-block"]')) {
                                    stats.lateCodeMutations++;
                                }
                            }
                        }
                        stats.lastMutationMs = Math.max(stats.lastMutationMs, dt);
                    });
                    w.__switchMo.observe(target, {
                        subtree: true,
                        childList: true,
                        characterData: true,
                        attributes: true,
                        attributeFilter: ['style', 'class'],
                    });
                    try {
                        w.__switchLo = new PerformanceObserver((list) => {
                            for (const entry of list.getEntries() as Array<
                                PerformanceEntry & { value?: number; hadRecentInput?: boolean }
                            >) {
                                if (!entry.hadRecentInput) stats.cls += entry.value || 0;
                            }
                        });
                        w.__switchLo.observe({ type: 'layout-shift', buffered: false });
                    } catch {}
                });

                const tabBtn = page.locator('.workspace-tab').filter({ hasText: title }).first();
                const startMs = Date.now();
                const { trace } = await withTrace(cdp, async () => {
                    await tabBtn.click();
                    await expect(page.locator('.chat-message-container:visible').first()).toBeVisible({ timeout: 15_000 });
                    // Wait 650ms to capture any late code-block re-highlighting / scroll re-anchoring / DOM churn
                    await page.waitForTimeout(650);
                });
                const wallMs = Date.now() - startMs;

                const stats = await page.evaluate(() => {
                    const w = window as unknown as {
                        __switchStats?: {
                            totalMutations: number;
                            lateMutations: number;
                            lateCodeMutations: number;
                            lastMutationMs: number;
                            cls: number;
                        };
                        __switchMo?: MutationObserver;
                        __switchLo?: PerformanceObserver;
                    };
                    w.__switchMo?.disconnect();
                    w.__switchLo?.disconnect();
                    return w.__switchStats!;
                });
                return { title, wallMs, ...stats, trace };
            };

            // Switch to tab 1 (evicted from KeepAlive max=6!) and tab 2 (evicted), then back to tab 8 (cached) and tab 1 (now cached)
            const uncached1 = await measureSwitch(threads[0]!.title);
            const uncached2 = await measureSwitch(threads[1]!.title);
            const cached1 = await measureSwitch(threads[0]!.title);
            const cached2 = await measureSwitch(threads[1]!.title);

            sharedReport.largeChatSwitchDesktop = {
                uncachedAvgMainThreadMs: Math.round(((uncached1.trace.totalMainThreadMs + uncached2.trace.totalMainThreadMs) / 2) * 100) / 100,
                uncachedAvgLateMutations: Math.round((uncached1.lateMutations + uncached2.lateMutations) / 2),
                uncachedAvgLateCodeMutations: Math.round((uncached1.lateCodeMutations + uncached2.lateCodeMutations) / 2),
                uncachedAvgLastMutationMs: Math.round((uncached1.lastMutationMs + uncached2.lastMutationMs) / 2),
                cachedAvgMainThreadMs: Math.round(((cached1.trace.totalMainThreadMs + cached2.trace.totalMainThreadMs) / 2) * 100) / 100,
                cachedAvgLateMutations: Math.round((cached1.lateMutations + cached2.lateMutations) / 2),
                cachedAvgLateCodeMutations: Math.round((cached1.lateCodeMutations + cached2.lateCodeMutations) / 2),
                samples: { uncached1, uncached2, cached1, cached2 },
            };
            saveReport();
            console.log('[PERF] largeChatSwitchDesktop:', JSON.stringify({
                uncachedAvgMainThreadMs: sharedReport.largeChatSwitchDesktop.uncachedAvgMainThreadMs,
                uncachedAvgLateMutations: sharedReport.largeChatSwitchDesktop.uncachedAvgLateMutations,
                uncachedAvgLateCodeMutations: sharedReport.largeChatSwitchDesktop.uncachedAvgLateCodeMutations,
                uncachedAvgLastMutationMs: sharedReport.largeChatSwitchDesktop.uncachedAvgLastMutationMs,
                cachedAvgMainThreadMs: sharedReport.largeChatSwitchDesktop.cachedAvgMainThreadMs,
                cachedAvgLateMutations: sharedReport.largeChatSwitchDesktop.cachedAvgLateMutations,
                cachedAvgLateCodeMutations: sharedReport.largeChatSwitchDesktop.cachedAvgLateCodeMutations,
            }));
        } finally {
            await cdp.detach();
        }
    });

    test('3. token streaming smoothness (prose + table + code block)', async ({ page, context }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width: 1280, height: 720 });

        const fullMarkdown = [
            '## Streaming Performance Analysis\n\n',
            'Here is a live streamed response containing prose, a GFM comparison table, and a syntax-highlighted TypeScript module.\n\n',
            '| Metric | Before | After | Delta | Target |\n',
            '| --- | ---: | ---: | ---: | --- |\n',
            '| Tab Drag Layout | 42 | 0 | -100% | Pass |\n',
            '| Chat Switch TBT | 380ms | 45ms | -88% | Pass |\n',
            '| Code Highlight Flash | 240ms | 0ms | -100% | Pass |\n',
            '| Mobile Scroll p95 | 44ms | 16ms | -64% | Pass |\n',
            '| Stream Frame p95 | 38ms | 15ms | -61% | Pass |\n\n',
            '```typescript\n',
            'export class SmoothStreamRenderer {\n',
            '    private cache = new Map<string, string>();\n',
            '    public render(key: string, source: string): string {\n',
            '        const existing = this.cache.get(key);\n',
            '        if (existing) return existing;\n',
            '        const output = source.trim().replace(/\\r\\n/g, "\\n");\n',
            '        this.cache.set(key, output);\n',
            '        return output;\n',
            '    }\n',
            '}\n',
            '```\n\n',
            'All sections finished cleanly without layout jank or redundant main-thread recomputations.',
        ].join('');

        // Split into ~100 realistic token chunks
        const chunks: string[] = [];
        for (let i = 0; i < fullMarkdown.length; i += 10) {
            chunks.push(fullMarkdown.slice(i, i + 10));
        }

        // Start a tiny local HTTP SSE responder? No — use Playwright page.route with ReadableStream!
        await page.route('**/api/__or3-e2e/chat/completions', async (route) => {
            const encoder = new TextEncoder();
            const stream = new ReadableStream({
                async start(controller) {
                    for (const chunk of chunks) {
                        const line = `data: ${JSON.stringify({ choices: [{ delta: { content: chunk }, finish_reason: null }] })}\n\n`;
                        controller.enqueue(encoder.encode(line));
                        await new Promise((r) => setTimeout(r, 16));
                    }
                    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                    controller.close();
                },
            });
            await route.fulfill({
                status: 200,
                headers: {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                },
                body: Buffer.from(await new Response(stream).arrayBuffer()),
            });
        });

        await page.goto('/__or3-chat-journey-test?workspace=1');
        await expect(page.getByTestId('production-chat-journey')).toBeVisible({ timeout: 60_000 });
        await page.goto('/chat');
        await waitForChatReady(page);

        // Replace route with an in-page fetch interceptor so chunks actually drip every 16ms!
        await page.evaluate((tokenChunks) => {
            const origFetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
                if (url.includes('/api/__or3-e2e/chat/completions')) {
                    const encoder = new TextEncoder();
                    const stream = new ReadableStream({
                        async start(controller) {
                            for (const chunk of tokenChunks) {
                                const line = `data: ${JSON.stringify({ choices: [{ delta: { content: chunk }, finish_reason: null }] })}\n\n`;
                                controller.enqueue(encoder.encode(line));
                                await new Promise((r) => setTimeout(r, 16));
                            }
                            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                            controller.close();
                        },
                    });
                    return new Response(stream, {
                        status: 200,
                        headers: { 'Content-Type': 'text/event-stream' },
                    });
                }
                return origFetch(input, init);
            };
        }, chunks);

        const cdp = await context.newCDPSession(page);
        try {
            const input = page.getByRole('textbox', { name: 'Message input' });
            await input.fill('Benchmark streaming tokens');
            await startFrameSampler(page);
            const { trace } = await withTrace(cdp, async () => {
                await page.getByRole('button', { name: 'Send message', exact: true }).click();
                await expect(page.getByText('All sections finished cleanly', { exact: false })).toBeVisible({
                    timeout: 30_000,
                });
                await page.waitForTimeout(200);
            }, 'streamingDesktop');
            const frames = await stopFrameSampler(page);

            sharedReport.streamingDesktop = {
                chunkCount: chunks.length,
                ...frames,
                ...trace,
            };
            saveReport();
            console.log('[PERF] streamingDesktop:', JSON.stringify(sharedReport.streamingDesktop));
        } finally {
            await cdp.detach();
        }
    });

    test('4. mobile multi-theme responsiveness (4x CPU throttle, scroll + switcher + drawer)', async ({
        page,
        context,
    }) => {
        test.setTimeout(180_000);
        await page.setViewportSize({ width: 390, height: 844 });
        await context.route('**/*', (route) =>
            new URL(route.request().url()).hostname === '127.0.0.1'
                ? route.continue()
                : route.abort('blockedbyclient')
        );

        await page.goto('/chat');
        await waitForChatReady(page);
        const threads = await seedLargeThreads(page, 4, 40);

        const cdp = await context.newCDPSession(page);
        await cdp.send('Emulation.setDeviceMetricsOverride', {
            width: 390,
            height: 844,
            deviceScaleFactor: 2,
            mobile: true,
        });
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });

        const mobileResults: Record<string, Record<string, unknown>> = {};
        try {
            for (const theme of ['blank', 'retro', 'material', 'liquid-glass', 'carbon']) {
                await context.addCookies([
                    { name: 'or3_active_theme', value: theme, domain: '127.0.0.1', path: '/' },
                ]);
                await page.evaluate((t) => {
                    localStorage.setItem('activeTheme', t);
                    localStorage.setItem('theme', 'dark');
                }, theme);
                await page.goto(`/chat/${threads[0]!.id}`);
                await waitForChatReady(page);
                await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
                await expect(page.locator('.chat-message-container:visible').first()).toBeVisible({ timeout: 20_000 });
                await page.waitForTimeout(300);

                // Measure scroll sweep on mobile
                await startFrameSampler(page);
                const { trace: scrollTrace } = await withTrace(cdp, async () => {
                    await page.evaluate(async () => {
                        const scroller = document.querySelector<HTMLElement>('.chat-message-list');
                        if (!scroller || scroller.scrollHeight <= scroller.clientHeight) {
                            throw new Error('Expected a scrollable conversation for the mobile benchmark');
                        }
                        const maxScroll = scroller.scrollHeight - scroller.clientHeight;
                        for (let i = 0; i < 16; i++) {
                            const frac = i < 8 ? 1 - i / 8 : (i - 8) / 8;
                            scroller.scrollTop = Math.round(maxScroll * frac);
                            await new Promise((r) => requestAnimationFrame(r));
                        }
                    });
                    await page.waitForTimeout(150);
                }, theme === 'blank' ? 'mobileScrollBlank' : undefined);
                const scrollFrames = await stopFrameSampler(page);

                // Measure sidebar drawer open + close on mobile
                await startFrameSampler(page);
                const { trace: drawerTrace } = await withTrace(cdp, async () => {
                    const openBtn = page.getByRole('button', { name: 'Open sidebar', exact: true });
                    await openBtn.click();
                    await expect(page.getByRole('dialog', { name: 'Navigation', exact: true })).toBeVisible();
                    await page.waitForTimeout(250);
                    await page.keyboard.press('Escape');
                    await page.waitForTimeout(250);
                }, theme === 'material' ? 'mobileDrawerMaterial' : undefined);
                const drawerFrames = await stopFrameSampler(page);

                mobileResults[theme] = {
                    scroll: { ...scrollFrames, ...scrollTrace },
                    drawer: { ...drawerFrames, ...drawerTrace },
                };
                console.log(`[PERF] mobile[${theme}]:`, JSON.stringify(mobileResults[theme]));
            }
            sharedReport.mobileThemes = mobileResults;
            saveReport();
        } finally {
            await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
            await cdp.detach();
        }
    });

    test('5. document switching keeps editor mounted with zero white/skeleton flash', async ({
        page,
        context,
    }) => {
        test.setTimeout(90_000);
        await page.setViewportSize({ width: 1440, height: 900 });
        await context.route('**/*', (route) =>
            new URL(route.request().url()).hostname === '127.0.0.1'
                ? route.continue()
                : route.abort('blockedbyclient')
        );
        await page.addInitScript(() => {
            localStorage.setItem('theme', 'dark');
            localStorage.setItem('activeTheme', 'blank');
        });
        await page.goto('/chat');
        await waitForChatReady(page);

        const docs = await page.evaluate(async () => {
            const dbs = await indexedDB.databases();
            const dbName = dbs.find((d) => d.name?.startsWith('or3-db'))?.name;
            if (!dbName) throw new Error('or3-db not found');
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
                const req = indexedDB.open(dbName);
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            });
            const postsStore = db.objectStoreNames.contains('current_posts')
                ? 'current_posts'
                : 'posts';
            const now = Math.floor(Date.now() / 1000);
            const created = [
                {
                    id: `perf-doc-1-${Date.now()}`,
                    title: 'Perf Document Alpha',
                    content: JSON.stringify({
                        type: 'doc',
                        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Alpha document body content for zero-flash switch check.' }] }],
                    }),
                    postType: 'doc',
                    created_at: now - 20,
                    updated_at: now - 10,
                    deleted: false,
                    clock: 1,
                },
                {
                    id: `perf-doc-2-${Date.now()}`,
                    title: 'Perf Document Beta',
                    content: JSON.stringify({
                        type: 'doc',
                        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Beta document body content for zero-flash switch check.' }] }],
                    }),
                    postType: 'doc',
                    created_at: now - 15,
                    updated_at: now - 5,
                    deleted: false,
                    clock: 1,
                },
            ];
            await new Promise<void>((resolve, reject) => {
                const tx = db.transaction(postsStore, 'readwrite');
                const store = tx.objectStore(postsStore);
                for (const row of created) store.put(row);
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
            });
            db.close();
            return created.map((d) => ({ id: d.id, title: d.title }));
        });

        await page.goto(`/docs/${docs[0]!.id}`);
        await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText(
            'Alpha document body content',
            { timeout: 20_000 }
        );

        await page.evaluate(() => {
            const w = window as unknown as {
                __docFlashStats?: {
                    skeletonSeen: number;
                    unavailableSeen: number;
                    invisibleSeen: number;
                    initialProseMirror: Element | null;
                };
                __docFlashMo?: MutationObserver;
            };
            const initialProseMirror = document.querySelector('.ProseMirror');
            const stats = {
                skeletonSeen: 0,
                unavailableSeen: 0,
                invisibleSeen: 0,
                initialProseMirror,
            };
            w.__docFlashStats = stats;
            w.__docFlashMo = new MutationObserver(() => {
                if (document.querySelector('.document-editor-skeleton')) stats.skeletonSeen++;
                if (document.querySelector('.document-unavailable')) stats.unavailableSeen++;
                const root = document.querySelector('.document-editor-root');
                if (root?.classList.contains('invisible')) stats.invisibleSeen++;
            });
            w.__docFlashMo.observe(document.body, {
                subtree: true,
                childList: true,
                attributes: true,
                attributeFilter: ['class'],
            });
        });

        // Switch from Doc Alpha -> Doc Beta -> Doc Alpha via sidebar or client navigation
        await page.evaluate((nextId) => {
            const nuxt = (window as unknown as { useNuxtApp?: () => { $router?: { push: (p: string) => void } } }).useNuxtApp?.();
            if (nuxt?.$router) {
                nuxt.$router.push(`/docs/${nextId}`);
                return;
            }
            const link = document.querySelector<HTMLElement>(`[href="/docs/${nextId}"]`);
            if (link) link.click();
        }, docs[1]!.id);
        // Fallback: click sidebar Docs button / item if router wasn't global
        const switchedToBeta = await page
            .getByRole('textbox', { name: 'Document body' })
            .filter({ hasText: 'Beta document body content' })
            .isVisible()
            .catch(() => false);
        if (!switchedToBeta) {
            const docsNav = page.getByText(docs[1]!.title, { exact: true }).first();
            if (await docsNav.isVisible().catch(() => false)) {
                await docsNav.click();
            } else {
                const docsTab = page.getByRole('button', { name: /docs|documents/i }).first();
                if (await docsTab.isVisible().catch(() => false)) await docsTab.click();
                await page.getByText(docs[1]!.title, { exact: true }).first().click();
            }
        }
        await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText(
            'Beta document body content',
            { timeout: 15_000 }
        );

        // Switch back to Doc Alpha
        await page.getByText(docs[0]!.title, { exact: true }).first().click();
        await expect(page.getByRole('textbox', { name: 'Document body' })).toContainText(
            'Alpha document body content',
            { timeout: 15_000 }
        );

        const flashResult = await page.evaluate(() => {
            const w = window as unknown as {
                __docFlashStats?: {
                    skeletonSeen: number;
                    unavailableSeen: number;
                    invisibleSeen: number;
                    initialProseMirror: Element | null;
                };
                __docFlashMo?: MutationObserver;
            };
            w.__docFlashMo?.disconnect();
            const currentPm = document.querySelector('.ProseMirror');
            return {
                skeletonSeen: w.__docFlashStats?.skeletonSeen ?? -1,
                unavailableSeen: w.__docFlashStats?.unavailableSeen ?? -1,
                invisibleSeen: w.__docFlashStats?.invisibleSeen ?? -1,
                sameProseMirrorNode: currentPm !== null && currentPm === w.__docFlashStats?.initialProseMirror,
            };
        });
        sharedReport.documentSwitchFlash = flashResult;
        saveReport();
        console.log('[PERF] documentSwitchFlash:', JSON.stringify(flashResult));
        expect(flashResult.skeletonSeen).toBe(0);
        expect(flashResult.unavailableSeen).toBe(0);
        expect(flashResult.invisibleSeen).toBe(0);
        expect(flashResult.sameProseMirrorNode).toBe(true);
    });
});
