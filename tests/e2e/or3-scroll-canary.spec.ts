import { expect, test, type Page, type TestInfo } from '@playwright/test';

test.skip(
    process.env.OR3_SCROLL_TEST_HARNESS !== 'true',
    'Scroll canary suite requires OR3_SCROLL_TEST_HARNESS=true'
);

type SerializedScrollState = {
    version: 1;
    contentKey?: string | number;
    mode: 'bottom' | 'anchor';
    anchors?: Array<{
        key: string | number;
        withinItem: number;
        index: number;
    }>;
    scrollTop: number;
};

type CanaryApi = {
    getSnapshot(): {
        renderedRows: number;
        scrollTop: number;
        scrollHeight: number;
        trackHeight: number;
        visibleAnchor: string | null;
        anchorOffset: number | null;
        bottomDistance: number;
        hasScrollApi: boolean;
        hasVisibleRows: boolean;
        tailRevision: number;
        retainedArray: boolean;
    };
    setBottomPadding(pixels: number): Promise<void>;
    setOverscan(render: number, prefetch: number): Promise<void>;
    setMutationMode(mode: 'append-prepend' | 'arbitrary'): void;
    scrollToIndex(index: number): Promise<{ hasApi: boolean; scrollTop: number }>;
    scrollToBottom(options?: { smooth?: boolean }): Promise<{
        hasApi: boolean;
        before: number;
        immediate: number;
        scrollTop: number;
        clientHeight: number;
        scrollHeight: number;
        trackHeight: string;
    }>;
    setBrowsing(value: boolean): void;
    captureScrollState(): SerializedScrollState | null;
    restoreScrollState(state: SerializedScrollState): Promise<void>;
    imageReadyAt(index: number): boolean;
    appendStreamingTail(): Promise<{ key: string; index: number }>;
    updateTailText(text: string): Promise<string | null>;
    updateRow(index: number, text: string): Promise<string | null>;
    getRenderedText(index: number): string | null;
    appendMessage(): void;
    mutateMiddle(): void;
    switchThread(): void;
};

const canary = (page: Page) =>
    page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.getSnapshot()
    );

type BrowsingPosition = Awaited<ReturnType<typeof canary>>;

// A wheel jump renders new rows, whose measured heights can legitimately
// change the raw offset. Establish the settled viewport before mutating the tail.
async function settledBrowsingPosition(page: Page): Promise<BrowsingPosition> {
    let previous: BrowsingPosition | undefined;
    await expect.poll(async () => {
        const next = await canary(page);
        const stable = previous !== undefined && next.hasVisibleRows
            && next.scrollTop === previous.scrollTop
            && next.scrollHeight === previous.scrollHeight
            && next.visibleAnchor === previous.visibleAnchor
            && next.anchorOffset === previous.anchorOffset;
        previous = next;
        return stable;
    }, { intervals: [100], timeout: 5000 }).toBe(true);
    expect(previous!.visibleAnchor).not.toBeNull();
    return previous!;
}

async function assertBrowsingPosition(page: Page, before: BrowsingPosition, info: TestInfo, gesture: string) {
    const after = await canary(page);
    expect(after.scrollTop).toBeCloseTo(before.scrollTop, 0);
    expect(after.visibleAnchor).toBe(before.visibleAnchor);
    expect(after.anchorOffset).toBeCloseTo(before.anchorOffset!, 0);
    await info.attach(`browsing-${gesture}`, { contentType: 'application/json', body: JSON.stringify({ before, after }) });
}

test.beforeEach(async ({ page }) => {
    await page.goto('/__or3-scroll-test');
    await expect(page.getByTestId('ready')).toHaveText('ready', {
        timeout: 30_000,
    });
});

test('paints streaming growth and late row resizes without a stale frame', async ({ page }, info) => {
    const evidence = await page.evaluate(async () => {
        const api = (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary;
        const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
        await api.appendStreamingTail();
        await api.updateTailText('Streaming paragraph.');
        await api.scrollToBottom();
        for (let i = 0; i < 8; i++) await frame();
        const root = document.querySelector<HTMLElement>('.canary-scroll')!;
        const errors: number[] = [];
        for (let i = 1; i <= 8; i++) {
            await api.updateTailText(Array.from({ length: i + 1 }, (_, n) => `Streaming paragraph ${n}.`).join('\n\n'));
            await frame();
            const rows = root.querySelectorAll<HTMLElement>('.or3-scroll-item');
            const last = rows[rows.length - 1]!;
            errors.push(last.getBoundingClientRect().bottom - root.getBoundingClientRect().top - root.clientHeight);
        }
        await api.scrollToIndex(50);
        await new Promise(resolve => setTimeout(resolve, 200));
        const row = root.querySelector<HTMLElement>('.or3-scroll-item')!;
        const before = api.getSnapshot();
        row.style.height = `${row.getBoundingClientRect().height + 80}px`;
        await frame();
        const after = api.getSnapshot();
        return { errors, before, after };
    });
    await info.attach('pre-paint-layout', { contentType: 'application/json', body: JSON.stringify(evidence) });
    expect(Math.max(...evidence.errors.map(Math.abs))).toBeLessThanOrEqual(1);
    expect(evidence.after.visibleAnchor).toBe(evidence.before.visibleAnchor);
    expect(evidence.after.anchorOffset).toBeCloseTo(evidence.before.anchorOffset!, 0);
});

test('keeps smooth bottom navigation animated while its destination grows', async ({ page }, info) => {
    const frames = await page.evaluate(async () => {
        const api = (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary;
        const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
        await api.appendStreamingTail();
        await api.updateTailText('Smooth streaming tail.');
        await api.scrollToBottom();
        for (let i = 0; i < 6; i++) await frame();
        const root = document.querySelector<HTMLElement>('.canary-scroll')!;
        root.dispatchEvent(new WheelEvent('wheel', { deltaY: -400 }));
        root.scrollTop -= 400;
        root.dispatchEvent(new Event('scroll'));
        const positions = [api.getSnapshot()];
        void api.scrollToBottom({ smooth: true });
        for (let i = 0; i < 30; i++) {
            await api.updateTailText(Array.from({ length: i + 2 }, (_, n) => `Smooth paragraph ${n}.`).join('\n\n'));
            await frame();
            positions.push(api.getSnapshot());
        }
        return positions;
    });
    await info.attach('smooth-growing-tail', { contentType: 'application/json', body: JSON.stringify(frames) });
    expect(frames.slice(1, 5).filter(frame => frame.bottomDistance > 5 && frame.scrollTop > frames[0]!.scrollTop + 1).length).toBeGreaterThanOrEqual(2);
    await expect.poll(async () => (await canary(page)).bottomDistance).toBeLessThanOrEqual(5);
    // Start a second animation from browsing, then interrupt it mid-flight.
    await page.locator('.canary-scroll').hover();
    await page.mouse.wheel(0, -500);
    await settledBrowsingPosition(page);
    await page.evaluate(() => { void (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary.scrollToBottom({ smooth: true }); });
    await page.waitForTimeout(50);
    await page.mouse.wheel(0, -500);
    const browsing = await settledBrowsingPosition(page);
    expect(browsing.bottomDistance).toBeGreaterThan(5);
    await page.evaluate(() => (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary.appendMessage());
    await page.waitForTimeout(200);
    await assertBrowsingPosition(page, browsing, info, 'smooth-interruption');
});

test('prefetches every decoded image before mounting its row', async ({
    page,
}) => {
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.setOverscan(1200, 5500)
    );
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.scrollToIndex(0)
    );
    const beforeJump = await canary(page);
    expect(beforeJump.renderedRows).toBeLessThan(50);
    for (const index of [5, 15, 25, 35, 45, 55, 65, 75, 85, 95]) {
        await expect
            .poll(() =>
                page.evaluate(
                    (targetIndex) =>
                        (
                            window as typeof window & {
                                __or3ScrollCanary: CanaryApi;
                            }
                        ).__or3ScrollCanary.imageReadyAt(targetIndex),
                    index
                )
            )
            .toBe(true);
        await page.evaluate(
            (targetIndex) =>
                (
                    window as typeof window & {
                        __or3ScrollCanary: CanaryApi;
                    }
                ).__or3ScrollCanary.scrollToIndex(targetIndex),
            index
        );
        await expect(
            page.locator(`[data-canary-index="${index}"] img[data-file-hash]`)
        ).toBeVisible();
        expect((await canary(page)).hasVisibleRows).toBe(true);
    }
});

test('follows streaming at the bottom but never snaps back while browsing', async ({
    page,
}, info) => {
    const bottomResult = await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.scrollToBottom()
    );
    expect(bottomResult).toMatchObject({ hasApi: true });
    expect(bottomResult.scrollTop).toBeGreaterThan(0);
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.appendMessage()
    );
    await expect.poll(async () => (await canary(page)).bottomDistance).toBeLessThanOrEqual(5);

    await page.evaluate(() => {
        const api = (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary;
        const element = document.querySelector<HTMLElement>('.canary-scroll')!;
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400 }));
        element.scrollTop = Math.max(0, element.scrollTop - 800);
        element.dispatchEvent(new Event('scroll'));
        return element.scrollTop;
    });
    const browsingTop = await settledBrowsingPosition(page);
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.appendMessage()
    );
    await page.waitForTimeout(200);
    await assertBrowsingPosition(page, browsingTop, info, 'browsingTop');

    await page.evaluate(() => {
        const element = document.querySelector<HTMLElement>('.canary-scroll')!;
        element.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true })
        );
        element.scrollTop = Math.max(0, element.scrollTop - 500);
        element.dispatchEvent(new Event('scroll'));
        return element.scrollTop;
    });
    const keyboardTop = await settledBrowsingPosition(page);
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.appendMessage()
    );
    await page.waitForTimeout(200);
    await assertBrowsingPosition(page, keyboardTop, info, 'keyboardTop');

    await page.evaluate(() => {
        const element = document.querySelector<HTMLElement>('.canary-scroll')!;
        element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        element.scrollTop = Math.max(0, element.scrollTop - 350);
        element.dispatchEvent(new Event('scroll'));
        return element.scrollTop;
    });
    const scrollbarTop = await settledBrowsingPosition(page);
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.appendMessage()
    );
    await page.waitForTimeout(200);
    await assertBrowsingPosition(page, scrollbarTop, info, 'scrollbarTop');

    await page.evaluate(() => {
        const element = document.querySelector<HTMLElement>('.canary-scroll')!;
        element.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
        element.scrollTop = Math.max(0, element.scrollTop - 350);
        element.dispatchEvent(new Event('scroll'));
        return element.scrollTop;
    });
    const touchTop = await settledBrowsingPosition(page);
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.appendMessage()
    );
    await page.waitForTimeout(200);
    await assertBrowsingPosition(page, touchTop, info, 'touchTop');
});

test('keeps browsing when native scrolling overtakes an instant bottom-follow write', async ({ page }, info) => {
    await expect.poll(() => page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary.imageReadyAt(95)
    )).toBe(true);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary.scrollToBottom()
    );
    await settledBrowsingPosition(page);
    const immediate = await page.evaluate(() => {
        const api = (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary;
        const root = document.querySelector<HTMLElement>('.canary-scroll')!;
        // A native scroll can overtake an instant programmatic write before
        // its queued scroll event is processed. Keep both in this task.
        void api.scrollToBottom();
        root.scrollTop = Math.max(0, root.scrollTop - 400);
        root.dispatchEvent(new Event('scroll'));
        return api.getSnapshot();
    });
    const browsing = await settledBrowsingPosition(page);
    await info.attach('overtaken-write', { contentType: 'application/json', body: JSON.stringify({ immediate, browsing }) });
    expect(browsing.bottomDistance).toBeGreaterThan(5);
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary.appendMessage()
    );
    await page.waitForTimeout(200);
    await assertBrowsingPosition(page, browsing, info, 'overtaken-bottom-write');
    // Explicit smooth navigation must still follow the tail while it settles.
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary.scrollToBottom({ smooth: true })
    );
    await expect.poll(async () => (await canary(page)).bottomDistance).toBeLessThanOrEqual(5);
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary.appendMessage()
    );
    await expect.poll(async () => (await canary(page)).bottomDistance).toBeLessThanOrEqual(5);
    // A hidden pane can clamp an instant write; restoring it must still follow.
    await page.evaluate(async () => {
        const api = (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary;
        const root = document.querySelector<HTMLElement>('.canary-scroll')!;
        root.style.display = 'none';
        await api.scrollToBottom();
        root.style.display = '';
    });
    await expect.poll(async () => (await canary(page)).bottomDistance).toBeLessThanOrEqual(5);
});

test('streams in place through the row revision while following the bottom', async ({
    page,
}) => {
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.setMutationMode('append-prepend')
    );
    const tail = await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.appendStreamingTail()
    );
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.scrollToBottom()
    );
    await expect
        .poll(async () => (await canary(page)).bottomDistance, { timeout: 5_000 })
        .toBeLessThanOrEqual(5);

    const tailRow = page.locator(
        `.or3-scroll-slice [data-canary-index="${tail.index}"]`
    );
    let previousHeight = (await tailRow.boundingBox())?.height ?? 0;
    for (const paragraphCount of [3, 6, 9]) {
        const text = Array.from(
            { length: paragraphCount },
            (_, index) => `Stream chunk ${index} for row growth.`
        ).join('\n\n');
        await page.evaluate(
            (value) =>
                (window as typeof window & { __or3ScrollCanary: CanaryApi })
                    .__or3ScrollCanary.updateTailText(value),
            text
        );

        await expect
            .poll(() =>
                page.evaluate(
                    (index) =>
                        (
                            window as typeof window & {
                                __or3ScrollCanary: CanaryApi;
                            }
                        ).__or3ScrollCanary.getRenderedText(index),
                    tail.index
                )
            )
            .toContain(`Stream chunk ${paragraphCount - 1} for row growth.`);
        await expect
            .poll(async () => (await canary(page)).bottomDistance, {
                timeout: 5_000,
            })
            .toBeLessThanOrEqual(5);

        const grownHeight = (await tailRow.boundingBox())?.height ?? 0;
        expect(grownHeight).toBeGreaterThan(previousHeight);
        previousHeight = grownHeight;
    }

    const snapshot = await canary(page);
    expect(snapshot.retainedArray).toBe(true);
    expect(snapshot.tailRevision).toBeGreaterThanOrEqual(3);

    // Edit-style suspension: while the list is held, growth must not follow.
    await page.evaluate(() => {
        const api = (window as typeof window & {
            __or3ScrollCanary: CanaryApi;
        }).__or3ScrollCanary;
        api.setBrowsing(true);
        const element = document.querySelector<HTMLElement>('.canary-scroll')!;
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400 }));
        element.scrollTop = Math.max(0, element.scrollTop - 1500);
        element.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(200);
    const heldTop = (await canary(page)).scrollTop;
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.updateTailText(
                'Suspended stream tail. '.repeat(80)
            )
    );
    await page.waitForTimeout(200);
    expect((await canary(page)).scrollTop).toBeCloseTo(heldTop, 0);
});

test('keeps a browsing viewport anchored while an offscreen tail streams in place', async ({
    page,
}, info) => {
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.setMutationMode('append-prepend')
    );
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.setOverscan(1200, 5500)
    );
    const tail = await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.appendStreamingTail()
    );
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.scrollToBottom()
    );
    await expect
        .poll(async () => (await canary(page)).bottomDistance, { timeout: 5_000 })
        .toBeLessThanOrEqual(5);

    await page.evaluate(() => {
        const element = document.querySelector<HTMLElement>('.canary-scroll')!;
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400 }));
        element.scrollTop = Math.max(0, element.scrollTop - 2500);
        element.dispatchEvent(new Event('scroll'));
        return element.scrollTop;
    });
    const browsingTop = await settledBrowsingPosition(page);
    await expect
        .poll(
            () =>
                page.evaluate(
                    (index) =>
                        (
                            window as typeof window & {
                                __or3ScrollCanary: CanaryApi;
                            }
                        ).__or3ScrollCanary.getRenderedText(index),
                    tail.index
                ),
            { timeout: 5_000 }
        )
        .toBeNull();

    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.updateTailText('offscreen chunk')
    );
    await page.waitForTimeout(200);
    await assertBrowsingPosition(page, browsingTop, info, 'browsingTop');

    await page.evaluate(
        (index) =>
            (window as typeof window & { __or3ScrollCanary: CanaryApi })
                .__or3ScrollCanary.scrollToIndex(index),
        tail.index
    );
    await expect
        .poll(() =>
            page.evaluate(
                (index) =>
                    (
                        window as typeof window & {
                            __or3ScrollCanary: CanaryApi;
                        }
                    ).__or3ScrollCanary.getRenderedText(index),
                tail.index
            )
        )
        .toContain('offscreen chunk');
});

test('resets streamed rows when the thread changes', async ({ page }) => {
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.setMutationMode('append-prepend')
    );
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.appendStreamingTail()
    );
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.updateTailText('about to reset')
    );
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.switchThread()
    );
    await expect
        .poll(async () => (await canary(page)).bottomDistance, { timeout: 5_000 })
        .toBeLessThanOrEqual(5);
    expect((await canary(page)).visibleAnchor).toMatch(/^canary-thread-b-/);

    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.updateRow(0, 'post-reset row')
    );
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.scrollToIndex(0)
    );
    await expect
        .poll(() =>
            page.evaluate(() =>
                (
                    window as typeof window & {
                        __or3ScrollCanary: CanaryApi;
                    }
                ).__or3ScrollCanary.getRenderedText(0)
            )
        )
        .toContain('post-reset row');
});

test('mounts only the tail and paints it at the bottom when the thread changes', async ({ page }, info) => {
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.setOverscan(1200, 5500)
    );
    const result = await page.evaluate(async () => {
        const mounted: number[] = [];
        const frames: Array<{ incoming: boolean; bottomDistance: number }> = [];
        const observer = new MutationObserver((records) => {
            for (const record of records) for (const node of record.addedNodes) {
                if (!(node instanceof Element)) continue;
                const rows = node.matches('.canary-message') ? [node] : [...node.querySelectorAll('.canary-message')];
                for (const row of rows) {
                    const key = (row as HTMLElement).dataset.canaryKey ?? '';
                    if (key.startsWith('canary-thread-b-')) mounted.push(Number(key.slice('canary-thread-b-'.length)));
                }
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        let sampling = true;
        const sample = () => {
            if (!sampling) return;
            const scroller = document.querySelector<HTMLElement>('.canary-scroll')!;
            const viewport = scroller.getBoundingClientRect();
            const incoming = [...scroller.querySelectorAll<HTMLElement>('.canary-message')].some((row) => {
                const box = row.getBoundingClientRect();
                return row.dataset.canaryKey?.startsWith('canary-thread-b-')
                    && box.bottom > viewport.top && box.top < viewport.bottom;
            });
            frames.push({ incoming, bottomDistance: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight });
            requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary.switchThread();
        await new Promise((resolve) => setTimeout(resolve, 1000));
        sampling = false;
        observer.disconnect();
        return { mounted, frames: frames.filter((frame) => frame.incoming) };
    });
    await info.attach('thread-change-frames', { contentType: 'application/json', body: JSON.stringify(result) });
    // The incoming thread opens at its bottom: the head row is never mounted,
    // and no painted frame shows it anywhere but pinned to the bottom.
    expect(result.mounted.length).toBeGreaterThan(0);
    expect(Math.min(...result.mounted)).toBeGreaterThan(50);
    expect(result.frames.length).toBeGreaterThan(0);
    for (const frame of result.frames) expect(frame.bottomDistance).toBeLessThanOrEqual(5);
});

test('preserves the visible keyed anchor through a middle mutation', async ({
    page,
}) => {
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.scrollToIndex(28)
    );
    await page.waitForTimeout(300);
    const before = await canary(page);
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.mutateMiddle()
    );
    await page.waitForTimeout(200);
    const after = await canary(page);

    expect(after.visibleAnchor).toBe(before.visibleAnchor);
    expect(after.anchorOffset).toBeCloseTo(before.anchorOffset ?? 0, 0);
    expect(after.hasVisibleRows).toBe(true);
});

test('keeps composer clearance reachable while a reply grows during a touch scroll', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const padding = 280;
    await page.evaluate(async pixels => {
        const api = (window as typeof window & { __or3ScrollCanary: CanaryApi }).__or3ScrollCanary;
        await api.setBottomPadding(pixels);
        await api.appendStreamingTail();
        await api.updateTailText('Streaming reply');
        await api.scrollToBottom();
    }, padding);
    await settledBrowsingPosition(page);
    const result = await page.evaluate(async () => {
        const root = document.querySelector<HTMLElement>('.canary-scroll')!;
        const last = root.querySelectorAll<HTMLElement>('.or3-scroll-item');
        const tail = last[last.length - 1]!;
        const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        root.dispatchEvent(new Event('touchstart', { bubbles: true }));
        root.scrollTop -= 350;
        await frame();
        const before = root.scrollTop;
        // One large layout change, such as an image loading in the reply.
        tail.style.height = `${tail.getBoundingClientRect().height + 410}px`;
        await frame();
        const after = root.scrollTop;
        root.scrollTop = root.scrollHeight;
        await frame();
        const clearance = root.getBoundingClientRect().bottom - tail.getBoundingClientRect().bottom;
        root.dispatchEvent(new Event('touchend', { bubbles: true }));
        return { before, after, clearance };
    });
    expect(result.after).toBe(result.before);
    expect(Math.abs(result.clearance - padding)).toBeLessThanOrEqual(2);
});

test('holds track height during a browsing gesture and commits without moving the anchor', async ({
    page,
}) => {
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.scrollToIndex(50)
    );
    // Let the keyed jump's visible-row measurements settle before testing
    // whether a later browsing gesture freezes new structural commits.
    await page.waitForTimeout(300);
    await page.evaluate(() => {
        const element = document.querySelector<HTMLElement>('.canary-scroll')!;
        element.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
        element.scrollTop -= 200;
        element.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(20);
    const before = await canary(page);

    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.appendMessage()
    );
    await page.waitForTimeout(20);
    const during = await canary(page);
    expect(during.trackHeight).toBe(before.trackHeight);

    await page.evaluate(() => {
        const element = document.querySelector<HTMLElement>('.canary-scroll')!;
        element.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    });
    await page.waitForTimeout(180);
    const after = await canary(page);
    expect(after.trackHeight).toBeGreaterThan(before.trackHeight);
    expect(after.visibleAnchor).toBe(before.visibleAnchor);
    expect(after.anchorOffset).toBeCloseTo(before.anchorOffset ?? 0, 0);
});

test('rapid content epochs cannot restore a stale thread position', async ({ page }) => {
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.scrollToIndex(28)
    );
    await page.evaluate(() => {
        const api = (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary;
        api.switchThread();
        api.switchThread();
        api.switchThread();
    });
    // Row heights can grow between two reads of a momentary bottom position.
    // Assert the current epoch after its existing viewport settlement check.
    const after = await settledBrowsingPosition(page);

    expect(after.visibleAnchor).toMatch(/^canary-thread-b-/);
    expect(after.bottomDistance).toBeLessThanOrEqual(5);
    expect(after.hasVisibleRows).toBe(true);
});

test('restores a browsing anchor and keeps it through later row growth', async ({
    page,
}) => {
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.setMutationMode('append-prepend')
    );
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.scrollToBottom()
    );
    await expect
        .poll(async () => (await canary(page)).bottomDistance, { timeout: 5_000 })
        .toBeLessThanOrEqual(5);

    // Browse up like a user, then capture the keyed anchor.
    await page.evaluate(() => {
        const element = document.querySelector<HTMLElement>('.canary-scroll')!;
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -400 }));
        element.scrollTop = Math.max(0, element.scrollTop - 2500);
        element.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(300);
    const state = await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.captureScrollState()
    );
    expect(state?.mode).toBe('anchor');

    // Move to the bottom first so a stale followingBottom mode would snap.
    await page.evaluate(() =>
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.scrollToBottom()
    );
    await expect
        .poll(async () => (await canary(page)).bottomDistance, { timeout: 5_000 })
        .toBeLessThanOrEqual(5);

    await page.evaluate(
        (value) =>
            (window as typeof window & { __or3ScrollCanary: CanaryApi })
                .__or3ScrollCanary.restoreScrollState(value),
        state!
    );
    const restored = await settledBrowsingPosition(page);
    expect(restored.bottomDistance).toBeGreaterThan(5);
    expect(restored.visibleAnchor).not.toBeNull();

    // A mounted row above the restored viewport grows: browsing intent must hold.
    const growthTarget = await page.evaluate(() => {
        const root = document.querySelector<HTMLElement>('.canary-scroll')!;
        const anchor = Array.from(
            root.querySelectorAll<HTMLElement>('[data-canary-key]')
        ).find(
            (element) =>
                element.dataset.canaryKey ===
                (window as typeof window & { __or3ScrollCanary: CanaryApi })
                    .__or3ScrollCanary.getSnapshot().visibleAnchor
        );
        const anchorRow = anchor?.closest<HTMLElement>('.or3-scroll-item');
        const anchorIndex = Number(anchorRow?.dataset.index);
        const rows = Array.from(
            root.querySelectorAll<HTMLElement>('.or3-scroll-item')
        ).filter(
            (row) =>
                !row.closest('.or3-scroll-hidden-pool') &&
                Number(row.dataset.index) < anchorIndex
        );
        const row = rows.at(-1);
        return row
            ? {
                  index: Number(row.dataset.index),
                  height: row.getBoundingClientRect().height,
              }
            : null;
    });
    expect(growthTarget).not.toBeNull();
    expect(growthTarget!.height).toBeGreaterThan(0);
    await page.evaluate((index) => {
        (window as typeof window & { __or3ScrollCanary: CanaryApi })
            .__or3ScrollCanary.updateRow(
                index,
                'Grown row for the restored anchor. '.repeat(120)
            );
    }, growthTarget!.index);
    await expect
        .poll(async () => {
            const row = page.locator(
                `.canary-scroll .or3-scroll-item[data-index="${growthTarget!.index}"]`
            );
            return row.evaluate((element) =>
                element.getBoundingClientRect().height
            );
        })
        .toBeGreaterThan(growthTarget!.height);
    // DOM growth precedes ResizeObserver's next-frame model/anchor commit.
    const afterGrowth = await settledBrowsingPosition(page);
    expect(afterGrowth.visibleAnchor).toBe(restored.visibleAnchor);
    expect(afterGrowth.anchorOffset).toBeCloseTo(restored.anchorOffset ?? 0, 0);
    expect(afterGrowth.bottomDistance).toBeGreaterThan(5);
});
