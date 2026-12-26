import { yieldToMain } from '~/utils/yield-to-main';

// A frame callback can run before the server-rendered content actually paints.
export function firstPaint(): Promise<void> {
    const fcp = 'first-contentful-paint';
    if (
        document.hidden ||
        !document.getElementById('__nuxt')?.firstElementChild ||
        performance.getEntriesByName(fcp).length
    ) {
        return yieldToMain();
    }

    return new Promise<void>(resolve => {
        let observer: PerformanceObserver | undefined;
        let finished = false;
        const timeout = setTimeout(finish, 300);

        function finish() {
            if (finished) return;
            finished = true;
            clearTimeout(timeout);
            observer?.disconnect();
            document.removeEventListener('visibilitychange', onVisibilityChange);
            void yieldToMain().then(resolve);
        }

        function onVisibilityChange() {
            if (document.hidden) finish();
        }

        document.addEventListener('visibilitychange', onVisibilityChange);
        if (
            typeof PerformanceObserver !== 'undefined' &&
            (!('supportedEntryTypes' in PerformanceObserver) ||
                PerformanceObserver.supportedEntryTypes.includes('paint'))
        ) {
            try {
                observer = new PerformanceObserver(list => {
                    if (list.getEntriesByName(fcp).length) finish();
                });
                observer.observe({ type: 'paint', buffered: true });
                return;
            } catch {
                // Older browsers may reject buffered observation.
            }
        }
        requestAnimationFrame(() => setTimeout(finish));
    });
}

/**
 * Evaluate the startup graph in several main-thread tasks. Every stage lives
 * in the preloaded startup chunks, so none of them waits on the network.
 */
export async function loadBootPlugins() {
    await firstPaint();
    await import('./stage-schemas').catch(() => undefined);
    await yieldToMain();
    await import('./stage-data').catch(() => undefined);
    await yieldToMain();
    await import('./stage-session').catch(() => undefined);
    await yieldToMain();
    const { default: plugins } = await import('./stage-plugins');
    await yieldToMain();
    // The server rendered the chat shell, so its chunks are already preloaded.
    if (document.getElementById('page-container')) {
        await import('~/components/chat/ChatInputDropper.vue').catch(() => undefined);
        await yieldToMain();
        await import('~/components/chat/ChatContainer.vue').catch(() => undefined);
        await yieldToMain();
    }
    return plugins;
}
