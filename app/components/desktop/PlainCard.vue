<script setup lang="ts">
import { computed } from 'vue';

// The remote gate mounts before Nuxt. Keep this shell independent of app injections.
// Each baseline is the card edge on the original 1536 × 1024 transparent canvas.
const poses = {
    private: ['private-agent', 903],
    enable: ['enable-key', 954],
    connected: ['mac-thumbs-up', 916],
    pair: ['pair-unplugged', 973],
    paired: ['device-connected', 980],
    settings: ['settings-vr', 851],
} as const;
const props = defineProps<{ busy?: boolean; pose?: keyof typeof poses }>();
const art = computed(() => {
    if (!props.pose) return;
    const [name, edge] = poses[props.pose];
    const path = '/chat-artwork/remote-access/barry-' + name;
    const sources = (ext: string) => [192, 384, 576]
        .map((width, i) => path + '-' + width + '.' + ext + ' ' + (i + 1) + 'x').join(', ');
    return { offset: -100 * edge / 1024 + '%', avif: sources('avif'), webp: sources('webp'), src: path + '-192.webp' };
});
</script>

<template>
    <main class="access-page" :class="{ 'has-art': art }">
        <section class="access-card" :aria-busy="busy">
            <picture v-if="art" class="access-art" :style="{ transform: 'translateY(' + art.offset + ')' }">
                <source type="image/avif" :srcset="art.avif" />
                <img :src="art.src" :srcset="art.webp" width="192" height="128" alt="" />
            </picture>
            <img class="access-logo" src="/logos/logo-svg.svg" alt="OR3 Chat" width="344" height="76" />
            <slot />
        </section>
    </main>
</template>

<style scoped>
.access-page {
    --art-width: clamp(7rem, 36vw, 11rem);
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    padding: 1.5rem 1rem;
    background: color-mix(in srgb, var(--md-on-surface) 3%, var(--md-surface));
    color: var(--md-on-surface);
    font: 400 1rem/1.5 var(--app-font-sans-current, system-ui);
}
.access-page.has-art {
    padding-top: calc(1rem + var(--art-width) * 2 / 3);
    padding-bottom: clamp(1.5rem, 9dvh, 6rem);
}
.access-card {
    position: relative;
    margin: auto;
    width: min(100%, 28rem);
    padding: clamp(1.25rem, 5vw, 2rem);
    display: flex;
    flex-direction: column;
    gap: 1rem;
    text-align: start;
    overflow-wrap: anywhere;
    background: var(--md-surface);
    border: var(--md-border-width, 1px) solid var(--md-border-color, var(--md-outline-variant));
    border-radius: var(--md-border-radius-large, var(--md-border-radius));
    box-shadow: var(--app-elevation-medium, var(--md-elevation-2));
}
.access-art {
    position: absolute;
    top: 0;
    right: .25rem;
    width: var(--art-width);
    pointer-events: none;
    user-select: none;
}
.access-art img { display: block; width: 100%; height: auto; }
.access-logo { width: 7.75rem; height: auto; margin-bottom: .35rem; }
:global(html:is(.dark, .dark-high-contrast, .dark-medium-contrast) .access-logo) {
    content: url('/logos/logo-svg-dark.svg');
}
.access-card :deep(h1) {
    margin: 0;
    font-size: clamp(1.35rem, 4vw, 1.55rem);
    font-weight: 600;
    line-height: 1.25;
    letter-spacing: -.025em;
}
.access-card :deep(p:not(.text-error, [role="alert"], .sr-only)) { color: var(--md-on-surface-variant); }
.access-card :deep([role="alert"]) { color: var(--md-error); }
.access-card :deep(.access-account) { margin-top: -.5rem; font-size: .9375rem; }
.access-card :deep(.access-action) { min-height: 3rem; font-size: 1rem; justify-content: center; }
.access-card :deep(.access-secondary) { min-height: 2.75rem; margin-block: -.5rem; justify-content: center; }
</style>
