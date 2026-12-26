import { mount } from '@vue/test-utils';
import { addIcon } from '@iconify/vue';
import { computed, nextTick, reactive, ref } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cacheHighlightHtml } from '../markdown/highlight-worker-pool';
import { WorkerCodeBlock } from '../markdown/worker-code-block';
import { StreamMarkdown } from '../stream-markdown';

const iconConfig = reactive({ mode: 'svg', cssSelectorPrefix: 'i-' });
const iconPack = ref('markdown-retro');
const iconNames = { 'ui.copy': 'copy', 'ui.check': 'check', 'ui.download': 'download' };

vi.mock('#imports', async importOriginal => ({
    ...await importOriginal<typeof import('#imports')>(),
    useAppConfig: () => ({ icon: iconConfig }),
}));
vi.mock('~/composables/useIcon', () => ({
    useIcon: (token: keyof typeof iconNames) => computed(() => `${iconPack.value}:${iconNames[token]}`),
}));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));

const code = 'const answer = 42;';
const source = `Opening paragraph.\n\n\`\`\`ts\n${code}\n\`\`\``;
const props = { content: source, shikiTheme: 'github-light', parseIncompleteMarkdown: false };
const copyButton = '[data-streamdown="copy-button"]';
const downloadButton = '[data-streamdown="download-button"]';

function cacheCode() {
    cacheHighlightHtml({ code, language: 'ts', theme: props.shikiTheme }, {},
        `<pre class="shiki"><code>${code}</code></pre>`);
}

afterEach(() => {
    iconConfig.mode = 'svg';
    iconPack.value = 'markdown-retro';
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('streaming markdown', () => {
    it('preserves static paragraphs and exact root whitespace across appends and rebases', async () => {
        let body = Array.from({ length: 240 }, (_, i) => `**Step ${i}** check the result & repeat.  `).join('\n\n');
        const stream = mount(StreamMarkdown, { props: { content: body + '\n\nNext', parseIncompleteMarkdown: true } });
        const full = mount(StreamMarkdown, { props: { ...props, content: body } });
        try {
            const first = stream.get('p').element;
            for (let i = 0; i < 66; i++) {
                body += '\n\nNext *step*.';
                await stream.setProps({ content: body + '\n\nNext' });
                if (i < 10) expect(stream.get('p').element).toBe(first);
                if (i === 0 || i === 65) {
                    await full.setProps({ content: body });
                    expect(stream.element.innerHTML).toBe(full.element.innerHTML + stream.element.lastElementChild!.outerHTML);
                }
            }
        } finally {
            stream.unmount();
            full.unmount();
        }
    });

    it('drops stale paragraphs on truncation, rewrites, policy and component changes', async () => {
        const body = 'See https://example.org';
        const stream = mount(StreamMarkdown, { props: { content: body + '\n\nNext', parseIncompleteMarkdown: true } });
        try {
            await stream.setProps({ content: body + '\n\nNext\n\nTail' });
            expect(stream.find('a').exists()).toBe(true);
            await stream.setProps({ allowedLinkPrefixes: [], content: body + '\n\nNext\n\nTail\n\nMore' });
            expect(stream.find('a').exists()).toBe(false);
            await stream.setProps({ components: { p: 'section' }, content: 'New\n\nTail' });
            expect(stream.get('section').text()).toBe('New');
            await stream.setProps({ components: {}, content: 'New\n\nNext\n\nTail' });
            await stream.setProps({ content: 'New\n\nNext' });
            expect(stream.findAll('p').map(p => p.text())).toEqual(['New', 'Next']);
            await stream.setProps({ content: 'Edit\n\nTail' });
            expect(stream.findAll('p').map(p => p.text())).toEqual(['Edit', 'Tail']);
        } finally {
            stream.unmount();
        }
    });

    it.each([
        'See [example][id]\n\n[id]: https://example.org',
        '<div>raw</div>',
        '- item\n- second',
        'Code `x`',
        'Price $5',
        'Heading\n===',
        'See [unsafe](javascript:alert)',
    ])('matches a fresh stream when prose gives way to %s', async block => {
        const content = `Start\n\nMore\n\n${block}\n\nTail`;
        const stream = mount(StreamMarkdown, { props: { content: 'Start\n\nMore', parseIncompleteMarkdown: true } });
        const fresh = mount(StreamMarkdown, { props: { content, parseIncompleteMarkdown: true } });
        try {
            await stream.setProps({ content: 'Start\n\nMore\n\nTail' });
            await stream.setProps({ content });
            expect(stream.element.innerHTML).toBe(fresh.element.innerHTML);
            expect(stream.find('a[href^="javascript:"]').exists()).toBe(false);
        } finally {
            stream.unmount();
            fresh.unmount();
        }
    });

    it('keeps an open code fence on the streaming path when it contains a reference definition', async () => {
        const opening = 'Settled paragraph.\n\n```yaml\n';
        const wrapper = mount(StreamMarkdown, {
            props: { content: opening + 'before: value\n', parseIncompleteMarkdown: true },
        });
        try {
            const prefix = wrapper.get('p').element;
            const fence = wrapper.get('[data-open-fence="true"]').element;
            await wrapper.setProps({ content: opening + 'before: value\n[key]: value\n' });
            expect(wrapper.get('p').element).toBe(prefix);
            expect(wrapper.get('[data-open-fence="true"]').element).toBe(fence);
            expect(fence.querySelector('code')?.textContent).toContain('[key]: value');
        } finally {
            wrapper.unmount();
        }
    });

    it('switches between a static clone and live children while disposing copy timers', async () => {
        cacheCode();
        vi.useFakeTimers();
        vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
        const wrapper = mount(StreamMarkdown, { props });
        let mounted = true;
        try {
            const staticRoot = wrapper.element;
            const staticCopy = wrapper.get(copyButton);
            await staticCopy.trigger('click');
            expect(staticCopy.text()).toBe('Copied');

            await wrapper.setProps({ shikiTheme: 'github-dark' });
            const liveRoot = wrapper.element;
            expect(liveRoot).not.toBe(staticRoot);
            expect(wrapper.findComponent(WorkerCodeBlock).exists()).toBe(true);
            expect(wrapper.findAll('pre code').map(block => block.text())).toEqual([code]);
            vi.advanceTimersByTime(2000);
            expect(staticCopy.text()).toBe('Copied');

            await wrapper.setProps({ ...props });
            expect(wrapper.element).not.toBe(liveRoot);
            expect(wrapper.findComponent(WorkerCodeBlock).exists()).toBe(false);
            expect(wrapper.findAll('pre.shiki code').map(block => block.text())).toEqual([code]);
            const remountedCopy = wrapper.get(copyButton);
            expect(remountedCopy.text()).toBe('Copy');
            await remountedCopy.trigger('click');
            wrapper.unmount();
            mounted = false;
            vi.advanceTimersByTime(2000);
            expect(remountedCopy.text()).toBe('Copied');
        } finally {
            if (mounted) wrapper.unmount();
        }
    });

    it('loads themed CSS icons and switches templates and copy icons with the active pack', async () => {
        const glyph = { body: '<path fill="currentColor" d="M1 1h10v10H1z"/>' };
        for (const name of ['markdown-retro:copy', 'markdown-retro:check', 'markdown-carbon:copy', 'markdown-carbon:download']) {
            addIcon(name, glyph);
        }
        cacheCode();
        iconConfig.mode = 'css';
        vi.useFakeTimers();
        vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
        const wrapper = mount(StreamMarkdown, { props, attachTo: document.body });
        try {
            const copy = wrapper.get(copyButton);
            const icon = copy.get('span.iconify').element;
            expect(icon.classList.contains('i-markdown-retro:copy')).toBe(true);
            expect(getComputedStyle(icon).getPropertyValue('--svg')).toContain('data:image/svg+xml');
            expect(wrapper.get(downloadButton).find('svg').exists()).toBe(true);

            await copy.trigger('click');
            expect(copy.text()).toBe('Copied');
            expect(icon.classList.contains('i-markdown-retro:check')).toBe(true);
            expect(getComputedStyle(icon).getPropertyValue('--svg')).toContain('data:image/svg+xml');
            vi.advanceTimersByTime(2000);
            expect(icon.classList.contains('i-markdown-retro:copy')).toBe(true);

            iconPack.value = 'markdown-carbon';
            await nextTick();
            const themedCopy = wrapper.get(copyButton);
            expect(themedCopy.get('span.iconify').classes()).toContain('i-markdown-carbon:copy');
            const download = wrapper.get(downloadButton).get('span.iconify').element;
            expect(download.classList.contains('i-markdown-carbon:download')).toBe(true);
            expect(getComputedStyle(download).getPropertyValue('--svg')).toContain('data:image/svg+xml');
            await themedCopy.trigger('click');
            expect(themedCopy.find('svg').exists()).toBe(true);
            vi.advanceTimersByTime(2000);
            expect(themedCopy.get('span.iconify').classes()).toContain('i-markdown-carbon:copy');

            iconConfig.mode = 'svg';
            await nextTick();
            expect(wrapper.get(copyButton).find('svg').exists()).toBe(true);
            expect(wrapper.get(downloadButton).find('svg').exists()).toBe(true);
        } finally {
            wrapper.unmount();
        }
    });
});
