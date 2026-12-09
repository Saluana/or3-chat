import { defineComponent, h, onBeforeUnmount, ref, watch, type VNode } from 'vue';
import { CodeBlock, CopyButton, DownloadButton } from 'streamdown-vue';
import AppIcon from '~/components/ui/AppIcon.vue';
import type { IconToken } from '~/config/icon-tokens';
import { createHighlightWorkerPool, type HighlightInput } from './highlight-worker-pool';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';

// The pool owns no worker until a mounted block requests highlighting, and
// terminates it after its last visible component lease has idled.
const pool = createHighlightWorkerPool(() => new Worker(
    new URL('../../workers/markdown-highlight.worker.ts', import.meta.url),
    { type: 'module' },
));
if (import.meta.hot) import.meta.hot.dispose(() => pool.dispose());

/** The library's button with its Lucide glyph swapped for the theme's icon. */
function themedAction(button: typeof CopyButton | typeof DownloadButton, icons: Record<string, IconToken>) {
    return defineComponent({
        extends: button,
        setup(props, context) {
            const render = button.setup!(props as never, context as never) as () => VNode;
            return () => {
                const vnode = render();
                const [, label] = vnode.children as [VNode, VNode];
                return h('button', vnode.props, [
                    h(AppIcon, { iconToken: icons[label.children as string], class: 'h-4 w-4' }),
                    label,
                ]);
            };
        },
    });
}
const ThemedCopyButton = themedAction(CopyButton, { Copy: 'ui.copy', Copied: 'ui.check' });
const ThemedDownloadButton = themedAction(DownloadButton, { Download: 'ui.download' });

export const WorkerCodeBlock = defineComponent({
    name: 'WorkerCodeBlock',
    extends: CodeBlock,
    inheritAttrs: false,
    setup(props, { attrs, slots }) {
        // SSR renders the library's plain code and never acquires a worker lease.
        let lease: ReturnType<typeof pool.acquire> | undefined;
        const active = useCachedViewActivity();
        let disposed = false;
        let pending = 0;
        let needsRefresh = false;
        const renderKey = ref(0);
        const release = () => {
            needsRefresh ||= pending > 0;
            lease?.release();
            lease = undefined;
        };
        onBeforeUnmount(() => { disposed = true; release(); });
        watch(active, (visible) => {
            if (!visible) { release(); return; }
            if (disposed || typeof window === 'undefined') return;
            lease = pool.acquire();
            // Remount interrupted/changed blocks when their lease returns;
            // completed HTML stays intact.
            if (needsRefresh) {
                needsRefresh = false;
                renderKey.value++;
            }
        }, { immediate: true, flush: 'sync' });
        const highlight = async (input: HighlightInput) => {
            if (!active.value || disposed || !lease) {
                if (!disposed) needsRefresh = true;
                throw new Error('Syntax highlighting unavailable');
            }
            pending++;
            try {
                return await lease.highlight(input);
            } finally {
                pending--;
            }
        };
        // A fence's closing newline would render as an empty, numbered last
        // line. Dropping it keeps the plain and highlighted markup the same
        // height, so nothing shifts when highlighting lands.
        return () => h(CodeBlock, {
            ...props,
            ...attrs,
            code: props.code.replace(/\r?\n$/, ''),
            key: renderKey.value,
            highlight,
            hideCopy: true,
            hideDownload: true,
        }, {
            ...slots,
            actions: () => [
                slots.actions?.(),
                props.hideDownload ? null : h(ThemedDownloadButton, { floating: false, 'data-streamdown': 'download-button' }),
                props.hideCopy ? null : h(ThemedCopyButton, { floating: false, 'data-streamdown': 'copy-button' }),
            ],
        });
    },
});
