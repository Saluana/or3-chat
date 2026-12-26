import { computed, onMounted, onUnmounted, type Ref } from 'vue';
import { useAsyncData, useNuxtApp } from '#imports';

// Public assets are not available to Nitro's internal $fetch during SSR.
// Vite supplies lazy raw modules so direct visits render the same Markdown.
const bundledPages = import.meta.glob(
    '../../../public/_documentation/**/*.md',
    { query: '?raw', import: 'default' }
) as Record<string, () => Promise<string>>;

export function useDocumentationContent(
    routePath: Ref<string>,
    contentOverride: Ref<string | undefined>
) {
    const nuxt = useNuxtApp();
    const initialPath = routePath.value;
    const serverRendered = nuxt.isHydrating && nuxt.payload.serverRendered;
    let clientFetched = false;
    const { data: fetchedContent, pending, error } = useAsyncData(
        () => `doc-content:v4:${routePath.value}`,
        async () => {
            const path = routePath.value;
            if (!path.startsWith('/documentation')) return '';

            const slug = path.replace(/^\/documentation/, '') || '/start/overview';
            const markdownPath = `/_documentation${slug}.md` as const;

            if (import.meta.server) {
                const load = bundledPages[`../../../public/_documentation${slug}.md`];
                if (!load) throw new Error('Documentation page not found');
                return await load();
            }
            clientFetched = true;
            return await $fetch<string, typeof markdownPath>(markdownPath, {
                responseType: 'text',
                credentials: 'omit',
            });
        },
        {
            server: true,
            lazy: false,
            default: () => '',
        }
    );

    // Hydration uses the SSR payload and skips the Markdown request. Let the
    // controlling worker verify and retain that same public page for offline use.
    const warmPage = () => {
        const slug = initialPath.slice('/documentation'.length) || '/start/overview';
        void fetch('/_documentation' + slug + '.md', { credentials: 'omit' }).catch(() => {});
    };
    let worker: ServiceWorkerContainer | undefined;
    onMounted(() => {
        if (!serverRendered || clientFetched || contentOverride.value || !fetchedContent.value ||
            typeof navigator.serviceWorker === 'undefined' || !/^\/documentation(?:\/[\w-]+)*$/.test(initialPath)) return;
        worker = navigator.serviceWorker;
        if (worker.controller) warmPage();
        else worker.addEventListener('controllerchange', warmPage, { once: true });
    });
    onUnmounted(() => worker?.removeEventListener('controllerchange', warmPage));

    const currentContent = computed(() => {
        if (error.value) {
            if (import.meta.client && !navigator.onLine && error.value.statusCode !== 404) {
                return `# Page Unavailable Offline\n\nReconnect to read this documentation page.\n\n[← Back to Documentation](/documentation)`;
            }
            return `# Page Not Found\n\nThe documentation page you're looking for doesn't exist.\n\n[← Back to Documentation](/documentation)`;
        }
        return fetchedContent.value || '';
    });

    const displayContent = computed(
        () => contentOverride.value || currentContent.value
    );

    return {
        fetchedContent,
        pending,
        error,
        currentContent,
        displayContent,
    };
}
