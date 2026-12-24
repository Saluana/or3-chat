import { onBeforeUnmount, watch, type Ref } from 'vue';
import type { Or3ScrollPrefetchRange } from 'or3-scroll';
import type { UiChatMessage } from '~/utils/chat/uiMessages';
import type { useChatViewport } from './useChatViewport';

/** Warm only a small neighborhood of settled replies, when the reader is idle. */
export function useTranscriptMarkdown<T>(options: {
    messages: Readonly<Ref<T[]>>;
    toUi: (row: T) => UiChatMessage;
    scrollContentKey: Readonly<Ref<string>>;
    viewActive: Readonly<Ref<boolean>>;
    viewport: ReturnType<typeof useChatViewport>;
    theme: Readonly<Ref<string>>;
    paused: Readonly<Ref<boolean>>;
}) {
    const { messages: allMessages, toUi, scrollContentKey, viewActive, viewport, theme: themeName, paused } = options;
    const { atBottom } = viewport;
    let markdownPrefetchRange: Or3ScrollPrefetchRange | undefined;
    let markdownPrefetchRunning = false;
    let cancelScheduledMarkdownPrefetch: (() => void) | undefined;
    let markdownPrefetchGeneration = 0;
    let prefetchMarkdown: typeof import('./message-markdown')['prefetchChatMessageMarkdown'] | undefined;
    const prefetchedMarkdown = new Set<UiChatMessage>();
    const MAX_MARKDOWN_PREFETCH_LENGTH = 20_000;
    const MARKDOWN_PREFETCH_ROWS = 24;
    const MARKDOWN_PREFETCH_SCROLL_COOLDOWN = 400;
    const MARKDOWN_PREFETCH_RETRY_DELAY = 150;
    let dialogDelay = MARKDOWN_PREFETCH_RETRY_DELAY;

    function canPrefetchMarkdown() {
        return !import.meta.server && viewActive.value && !paused.value;
    }

    function markdownPrefetchDelay() {
        const cooldown = MARKDOWN_PREFETCH_SCROLL_COOLDOWN - (Date.now() - viewport.lastScrollActivity());
        if (cooldown > 0) return cooldown;
        if (document.querySelector('[role="dialog"]')) {
            const delay = dialogDelay;
            dialogDelay = Math.min(dialogDelay * 2, 3000);
            return delay;
        }
        dialogDelay = MARKDOWN_PREFETCH_RETRY_DELAY;
        return 0;
    }

    function scheduleMarkdownPrefetch() {
        if (cancelScheduledMarkdownPrefetch || markdownPrefetchRunning || !canPrefetchMarkdown() || !allMessages.value.length) return;
        const generation = markdownPrefetchGeneration;
        const delay = markdownPrefetchDelay();
        if (delay) {
            const timer = setTimeout(() => {
                cancelScheduledMarkdownPrefetch = undefined;
                scheduleMarkdownPrefetch();
            }, delay);
            cancelScheduledMarkdownPrefetch = () => clearTimeout(timer);
            return;
        }

        const run = async (deadline?: IdleDeadline) => {
            if (generation !== markdownPrefetchGeneration) return;
            cancelScheduledMarkdownPrefetch = undefined;
            if (!canPrefetchMarkdown()) return;
            if (markdownPrefetchDelay()) {
                scheduleMarkdownPrefetch();
                return;
            }

            const range = atBottom.value ? undefined : markdownPrefetchRange;
            const messages = allMessages.value;
            const end = Math.min(range?.endIndex ?? messages.length - 1, messages.length - 1);
            const start = Math.min(range?.startIndex ?? 0, end);
            // History opens at the bottom. Once the virtualizer reports a range,
            // warm the area around its center (or the newest rows at the bottom).
            const center = end === messages.length - 1 ? end : Math.floor((start + end) / 2);
            const windowStart = Math.max(start, Math.min(center - MARKDOWN_PREFETCH_ROWS / 2, end + 1 - MARKDOWN_PREFETCH_ROWS));
            const rows = messages.slice(windowStart, Math.min(end + 1, windowStart + MARKDOWN_PREFETCH_ROWS)).map(toUi);

            // Keep only the current neighborhood so a return visit can warm rows
            // whose completed Markdown has since been evicted.
            for (const row of prefetchedMarkdown) {
                if (!rows.includes(row)) prefetchedMarkdown.delete(row);
            }
            const [candidate] = rows.map((row, index) => ({ row, distance: Math.abs(windowStart + index - center) }))
                .filter(({ row }) => row.role === 'assistant' && !row.pending && !row.isWorkflow &&
                    row.text && row.text.length <= MAX_MARKDOWN_PREFETCH_LENGTH && !prefetchedMarkdown.has(row))
                .sort((a, b) => a.distance - b.distance);
            if (!candidate) return;
            if (deadline && !deadline.didTimeout && deadline.timeRemaining() <= 8) {
                scheduleMarkdownPrefetch();
                return;
            }

            markdownPrefetchRunning = true;
            try {
                if (prefetchMarkdown) {
                    const theme = themeName.value.startsWith('dark') ? 'github-dark' : 'github-light';
                    prefetchedMarkdown.add(candidate.row);
                    try {
                        await prefetchMarkdown(candidate.row, theme);
                    } catch {
                        // Markdown and syntax highlighting still load when the row mounts.
                    }
                } else {
                    // Start the first message in a fresh idle callback after the import settles.
                    prefetchMarkdown = (await import('./message-markdown')).prefetchChatMessageMarkdown;
                }
            } catch {
                // The renderer handles its own loading errors. Avoid repeated import retries.
                return;
            } finally {
                if (generation === markdownPrefetchGeneration) markdownPrefetchRunning = false;
            }
            if (generation === markdownPrefetchGeneration) scheduleMarkdownPrefetch();
        };
        if (typeof window.requestIdleCallback === 'function') {
            const idle = window.requestIdleCallback(run, { timeout: 1200 });
            cancelScheduledMarkdownPrefetch = () => window.cancelIdleCallback(idle);
        } else {
            const timer = setTimeout(run, MARKDOWN_PREFETCH_RETRY_DELAY);
            cancelScheduledMarkdownPrefetch = () => clearTimeout(timer);
        }
    }

    function resetMarkdownPrefetch() {
        markdownPrefetchGeneration++;
        prefetchedMarkdown.clear();
        cancelScheduledMarkdownPrefetch?.();
        cancelScheduledMarkdownPrefetch = undefined;
        markdownPrefetchRunning = false;
    }
    watch(scrollContentKey, () => {
        markdownPrefetchRange = undefined;
        resetMarkdownPrefetch();
    }, { flush: 'sync' });
    watch(viewActive, (active) => {
        if (!active) resetMarkdownPrefetch();
    }, { flush: 'sync' });
    watch(themeName, () => {
        resetMarkdownPrefetch();
        scheduleMarkdownPrefetch();
    });
    watch([allMessages, viewActive, atBottom, paused], scheduleMarkdownPrefetch, { immediate: true, flush: 'post' });
    onBeforeUnmount(resetMarkdownPrefetch);

    return (range: Or3ScrollPrefetchRange) => {
        markdownPrefetchRange = range;
        scheduleMarkdownPrefetch();
    };
}
