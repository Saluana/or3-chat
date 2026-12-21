import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { MermaidBlock } from 'streamdown-vue';
import { defineComponent, h, nextTick, reactive } from 'vue';
import { prefetchMarkdownAndCode, StreamMarkdown, streamMarkdownComponents } from '../../stream-markdown';
import { cacheHighlightHtml, createHighlightWorkerPool, type HighlightRequest, type HighlightResponse } from '../highlight-worker-pool';
import { shikiGrammarLoaders } from '../shiki-grammars';
import { WorkerCodeBlock } from '../worker-code-block';

vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));

function fixture() {
    const workers: Array<{
        onmessage: ((event: MessageEvent<HighlightResponse>) => void) | null;
        onerror: (() => void) | null;
        onmessageerror: (() => void) | null;
        postMessage: ReturnType<typeof vi.fn>;
        terminate: ReturnType<typeof vi.fn>;
    }> = [];
    const pool = createHighlightWorkerPool(() => {
        const worker = { onmessage: null, onerror: null, onmessageerror: null, postMessage: vi.fn((message) => structuredClone(message)), terminate: vi.fn() };
        workers.push(worker);
        return worker as unknown as Worker;
    });
    const finish = (index: number, html: string) => {
        const worker = workers[index]!;
        const request = worker.postMessage.mock.calls.findLast(([message]) => 'id' in message)![0] as HighlightRequest;
        worker.onmessage?.({ data: { id: request.id, html } } as MessageEvent<HighlightResponse>);
    };
    return { pool, workers, finish };
}
const input = (code: string) => ({ code, language: 'ts', theme: 'github-light' });
afterEach(() => vi.useRealTimers());

describe('completed markdown fragment cache', () => {
    const source = '```ts\nconst cached = 42;\n```';
    const code = 'const cached = 42;';
    const theme = { light: 'github-light', dark: 'github-dark' };
    const image = defineComponent({
        props: ['src'],
        setup: props => () => h('img', { src: props.src }),
    });
    const props = {
        content: source, parseIncompleteMarkdown: false, shikiTheme: theme,
        components: { ...streamMarkdownComponents, img: image },
    };

    function cacheCode() {
        cacheHighlightHtml({ code, language: 'ts', theme }, {},
            `<pre class="shiki shiki-themes"><code>${code}</code></pre>`);
    }

    it('prepares a template once, clones it on mount, and delegates copy and download', async () => {
        cacheCode();
        vi.useFakeTimers();
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { userAgent: navigator.userAgent, clipboard: { writeText } });
        const createElement = vi.spyOn(document, 'createElement');
        const createUrl = vi.fn().mockReturnValue('blob:code');
        const revokeUrl = vi.fn();
        vi.stubGlobal('URL', class extends URL {
            static override createObjectURL = createUrl;
            static override revokeObjectURL = revokeUrl;
        });
        const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
            expect(this.download).toBe('file.ts');
            expect(this.href).toBe('blob:code');
        });
        const wrappers: Array<{ unmount: () => void }> = [];
        try {
            await prefetchMarkdownAndCode(source, theme, { components: props.components });
            expect(createElement.mock.calls.filter(([tag]) => tag === 'template')).toHaveLength(1);
            const first = mount(StreamMarkdown, { props });
            wrappers.push(first);
            const second = mount(StreamMarkdown, { props });
            wrappers.push(second);
            expect(createElement.mock.calls.filter(([tag]) => tag === 'template')).toHaveLength(1);
            expect(first.findComponent(WorkerCodeBlock).exists()).toBe(false);
            expect(second.findComponent(WorkerCodeBlock).exists()).toBe(false);
            expect(first.get('pre.shiki code').text()).toBe(code);
            expect(first.get('pre').element).not.toBe(second.get('pre').element);
            expect(document.getElementById('streamdown-dual-theme-styles')).toBeTruthy();

            const copy = first.get('[data-streamdown="copy-button"]');
            const originalIcon = copy.get('svg').html();
            await copy.get('path').trigger('click');
            await nextTick();
            expect(writeText).toHaveBeenCalledExactlyOnceWith(code);
            expect(copy.text()).toBe('Copied');
            expect(copy.get('svg').html()).not.toBe(originalIcon);
            expect(second.get('[data-streamdown="copy-button"]').text()).toBe('Copy');
            vi.advanceTimersByTime(2000);
            expect(copy.text()).toBe('Copy');
            expect(copy.get('svg').html()).toBe(originalIcon);

            await first.get('[data-streamdown="download-button"]').trigger('click');
            expect(createUrl).toHaveBeenCalledWith(expect.any(Blob));
            expect(download).toHaveBeenCalledOnce();
            expect(revokeUrl).toHaveBeenCalledWith('blob:code');

            await first.setProps({ codeBlockHideCopy: true });
            expect(first.find('[data-streamdown="copy-button"]').exists()).toBe(false);
            expect(first.findComponent(WorkerCodeBlock).exists()).toBe(false);
        } finally {
            wrappers.forEach(wrapper => wrapper.unmount());
            vi.unstubAllGlobals();
            createElement.mockRestore();
            download.mockRestore();
        }
    });

    it('uses live components for cold fences, custom images, and Mermaid', async () => {
        cacheCode();
        const wrapper = mount(StreamMarkdown, { props });
        try {
            expect(wrapper.findComponent(WorkerCodeBlock).exists()).toBe(false);
            await wrapper.setProps({ content: source + '\n\n```ts\nconst cold = 1;\n```' });
            expect(wrapper.findAllComponents(WorkerCodeBlock)).toHaveLength(2);
            await wrapper.setProps({ content: source + '\n\n![custom](https://example.com/image.png)' });
            expect(wrapper.findComponent(WorkerCodeBlock).exists()).toBe(true);
            expect(wrapper.findComponent(image).exists()).toBe(true);
            await wrapper.setProps({ content: source + '\n\n```mermaid\ngraph TD\n```' });
            expect(wrapper.findComponent(WorkerCodeBlock).exists()).toBe(true);
            expect(wrapper.findComponent(MermaidBlock).exists()).toBe(true);
        } finally {
            wrapper.unmount();
        }
    });
});

describe('syntax highlighting worker ownership', () => {
    it.each(['typescript', 'missing', 'failed'])('answers a %s grammar request without consuming the active job', async kind => {
        const { pool, workers, finish } = fixture();
        const loader = vi.spyOn(shikiGrammarLoaders, 'typescript');
        if (kind === 'failed') loader.mockRejectedValueOnce(new Error('offline'));
        try {
            const pending = pool.acquire().highlight(input('const value = 1'));
            const worker = workers[0]!;
            const grammar = kind === 'missing' ? 'unknown' : 'typescript';
            worker.onmessage?.({ data: { grammar } } as MessageEvent<HighlightResponse>);
            await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledTimes(2));
            const reply = worker.postMessage.mock.lastCall![0];
            expect(reply.grammar).toBe(grammar);
            if (kind === 'typescript') {
                expect(reply.definition).toEqual((await import('@shikijs/langs/typescript')).default);
                finish(0, 'highlighted');
                await expect(pending).resolves.toBe('highlighted');
            } else {
                expect(reply.definition).toBeUndefined();
                const { id } = worker.postMessage.mock.calls[0]![0];
                worker.onmessage?.({ data: { id, failed: true } } as MessageEvent<HighlightResponse>);
                await expect(pending).rejects.toThrow('unavailable');
                const next = pool.acquire().highlight(input('retry'));
                finish(0, 'retry html');
                await expect(next).resolves.toBe('retry html');
            }
        } finally {
            loader.mockRestore();
            pool.dispose();
        }
    });

    it('shares one worker, coalesces queued snapshots, and releases it after its last owner idles', async () => {
        vi.useFakeTimers();
        const { pool, workers, finish } = fixture();
        const left = pool.acquire(), right = pool.acquire();
        expect(workers).toHaveLength(0);
        try {
            const first = left.highlight(input('first'));
            const replaced = left.highlight(input('second')).catch(() => 'superseded');
            const theme = reactive({ light: 'github-light', dark: 'github-dark' });
            const latest = left.highlight({ ...input('latest'), theme });
            theme.light = 'changed after enqueue';
            const other = right.highlight(input('other'));
            expect(await replaced).toBe('superseded');
            expect(workers).toHaveLength(1);
            expect(workers[0]!.postMessage).toHaveBeenCalledTimes(1);
            finish(0, 'first html');
            expect(await first).toBe('first html');
            expect(workers[0]!.postMessage.mock.lastCall![0].code).toBe('latest');
            expect(workers[0]!.postMessage.mock.lastCall![0].theme.light).toBe('github-light');
            finish(0, 'latest html');
            expect(await latest).toBe('latest html');
            expect(workers[0]!.postMessage.mock.lastCall![0].code).toBe('other');
            finish(0, 'other html');
            expect(await other).toBe('other html');
            left.release();
            expect(workers[0]!.terminate).not.toHaveBeenCalled();
            right.release();
            // A block mounted within the idle window reuses the warm worker.
            vi.advanceTimersByTime(29_000);
            expect(workers[0]!.terminate).not.toHaveBeenCalled();
            const returning = pool.acquire();
            vi.advanceTimersByTime(5_000);
            const warm = returning.highlight(input('warm'));
            expect(workers).toHaveLength(1);
            finish(0, 'warm html');
            expect(await warm).toBe('warm html');
            returning.release();
            vi.advanceTimersByTime(30_000);
            expect(workers[0]!.terminate).toHaveBeenCalledOnce();
            const next = pool.acquire();
            const result = next.highlight(input('new owner'));
            expect(workers).toHaveLength(2);
            finish(1, 'new html');
            expect(await result).toBe('new html');
            next.release();
        } finally { pool.dispose(); }
    });

    it('drops unmounted consumers while allowing another block to finish', async () => {
        vi.useFakeTimers();
        const { pool, workers, finish } = fixture();
        const left = pool.acquire(), right = pool.acquire();
        try {
            const removed = left.highlight(input('removed')).catch(() => 'released');
            const pending = right.highlight(input('remaining'));
            left.release();
            expect(await removed).toBe('released');
            finish(0, 'obsolete html');
            finish(0, 'remaining html');
            expect(await pending).toBe('remaining html');
            right.release();
            vi.advanceTimersByTime(30_000);
            expect(workers[0]!.terminate).toHaveBeenCalledOnce();
            await expect(left.highlight(input('late'))).rejects.toThrow('unavailable');
        } finally { pool.dispose(); }
    });

    it.each(['error', 'messageerror', 'timeout'] as const)('settles every pending job after %s and avoids a streaming restart loop', async (failure) => {
        vi.useFakeTimers();
        const { pool, workers, finish } = fixture();
        const left = pool.acquire(), right = pool.acquire();
        try {
            const first = left.highlight(input('first')).catch(() => 'failed');
            const second = right.highlight(input('second')).catch(() => 'failed');
            if (failure === 'timeout') vi.advanceTimersByTime(20_000);
            else if (failure === 'error') workers[0]!.onerror?.();
            else workers[0]!.onmessageerror?.();
            expect(await first).toBe('failed');
            expect(await second).toBe('failed');
            expect(workers[0]!.terminate).toHaveBeenCalledOnce();
            await expect(left.highlight(input('next token'))).rejects.toThrow('unavailable');
            expect(workers).toHaveLength(1);
            left.release(); right.release();
            const next = pool.acquire();
            const result = next.highlight(input('new owner'));
            finish(0, 'late old worker message');
            finish(1, 'new html');
            expect(await result).toBe('new html');
            next.release();
        } finally { pool.dispose(); }
    });

    it('bounds queued snapshots and rejects excessive code without starting a worker', async () => {
        const { pool, workers } = fixture();
        const first = pool.acquire();
        try {
            await expect(first.highlight(input('x'.repeat(250_001)))).rejects.toThrow('unavailable');
            expect(workers).toHaveLength(0);
            const pending = [first.highlight(input('active')).catch(() => 'released')];
            for (let i = 0; i < 64; i++) pending.push(pool.acquire().highlight(input('queued')).catch(() => 'released'));
            await expect(pool.acquire().highlight(input('over capacity'))).rejects.toThrow('unavailable');
            expect(workers[0]!.postMessage).toHaveBeenCalledTimes(1);
            pool.dispose();
            expect(await Promise.all(pending)).toHaveLength(65);
            expect(workers[0]!.terminate).toHaveBeenCalledOnce();
        } finally { pool.dispose(); }
    });
});
