<script setup lang="ts">
import { computed, ref, shallowRef, useId, watch } from 'vue';
import { useDocumentVisibility, useElementVisibility, usePreferredReducedMotion } from '@vueuse/core';
import type { BirdAppearance } from '~~/packages/agent-connector/src/contracts';
import type { BirdPreference } from '~~/shared/agents/types';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { activeBird, baseBird, displayedBird, preferredPhoto } from './birds';
import birds from './full-birds.json';
import { filename } from './bird-home.json';

const props = defineProps<{
    agentKey?: string;
    avatar?: string;
    bird?: BirdPreference;
    sleeping?: boolean;
    animated?: boolean;
}>();

const session = useAgentSession();
const broken = ref<string>();
const picture = computed(() => props.avatar === broken.value ? undefined : preferredPhoto(props.avatar, props.bird));
const catalog = new Map(Object.entries(birds));
const selection = computed(() => displayedBird(activeBird(props.bird)));
const id = computed(() => selection.value?.id ?? baseBird(props.agentKey ?? 'hermes'));
const hatch = computed(() => id.value.startsWith('custom-') ? id.value : undefined);
const portrait = ref<string>();
const appearance = shallowRef<BirdAppearance>();
const src = computed(() => {
    const file = catalog.get(id.value);
    return file ? '/agent-birds/' + file : selection.value?.portrait || portrait.value;
});
const animated = computed(() => props.animated && props.bird?.animated !== false);

// The portrait and the optional 3D appearance share one authorized session read.
// Keep the space empty while waiting rather than showing a different bird.
watch([hatch, () => hatch.value && session.state.status, () => props.animated], async ([key], [previous], cleanup) => {
    if (key !== previous) {
        portrait.value = undefined;
        appearance.value = undefined;
    }
    if (!key) return;
    let retired = false;
    cleanup(() => { retired = true; });
    const [image, model] = await Promise.all([
        session.loadBird(key, 'portrait'),
        props.animated ? session.loadBirdAppearance(key) : undefined,
    ]);
    // An upgraded host can return the very same portrait with new 3D data.
    if (retired || !image) return;
    portrait.value = image;
    appearance.value = model;
}, { immediate: true });

// Stagger neighboring birds without a timer or a different first render on hydration.
let seed = 0;
for (const char of useId()) seed = (Math.imul(seed, 31) + char.charCodeAt(0)) >>> 0;
const phase = (Math.imul(seed, 0x9e3779b1) >>> 0) / 2 ** 32;
const timing = {
    '--delay': `-${(phase * 20).toFixed(3)}s`,
    '--idle': `${(18 + (seed % 37) * 0.13).toFixed(2)}s`,
    '--breath': `${(3.2 + (seed % 17) * 0.09).toFixed(2)}s`,
};

interface HomeBird {
    prepare?(): Promise<void>;
    paint(seconds: number): void;
    dispose(): void;
}
interface Studio {
    createHomeBird(canvas: HTMLCanvasElement, id: string, phase: number,
        appearance?: BirdAppearance): HomeBird;
}

const stage = ref<HTMLElement>();
const canvas = ref<HTMLCanvasElement>();
const live = ref(false);
const visible = useElementVisibility(stage);
const documentState = useDocumentVisibility();
const motion = usePreferredReducedMotion();
// Home stays mounted beneath the fullscreen editor. Intersection alone cannot
// tell when a modal has made the underlying surface inaccessible.
const covered = ref(false);
watch(stage, (element, _, cleanup) => {
    if (!element) return;
    const check = () => { covered.value = !!element.parentElement?.closest('[inert], [aria-hidden="true"]'); };
    const observer = new MutationObserver(check);
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        observer.observe(parent, { attributes: true, attributeFilter: ['inert', 'aria-hidden'] });
    }
    cleanup(() => observer.disconnect());
    check();
}, { flush: 'post' });
const play = computed(() => animated.value && !props.sleeping && motion.value === 'no-preference');
// Studio's first blink closes both eyes at 3.56s, well before any peck.
const pose = computed(() => props.sleeping ? 'sleep' : play.value ? 'live' : 'still');
// Catalog strips include their own still and sleep frames. Picker thumbnails
// use the portrait. A full-size custom bird can paint its rest pose just once.
const render = computed(() => props.animated && visible.value && !covered.value &&
    documentState.value === 'visible' && (hatch.value ? !!appearance.value : play.value && catalog.has(id.value)));

// Each visible appearance owns a fresh canvas. A late module import must never
// revive a retired bird or draw into the next selection's WebGL context.
watch(canvas, async (surface, _, cleanup) => {
    if (!surface) return;
    const key = id.value;
    const firstPose = pose.value;
    const custom = appearance.value;
    let retired = false;
    let bird: HomeBird | undefined;
    let resize: ResizeObserver | undefined;
    let frame = 0;
    const stop = () => {
        if (retired) return;
        retired = true;
        live.value = false;
        cancelAnimationFrame(frame);
        resize?.disconnect();
        surface.removeEventListener('webglcontextlost', stop);
        bird?.dispose();
    };
    cleanup(stop);
    surface.addEventListener('webglcontextlost', stop);
    try {
        const url = '/agent-birds/' + filename;
        const studio: Studio = await import(/* @vite-ignore */ url);
        if (retired) return;
        const size = () => {
            const side = Math.min(512, Math.max(1, Math.round(surface.clientWidth * devicePixelRatio)));
            if (surface.width !== side || surface.height !== side) surface.width = surface.height = side;
        };
        size();
        let resized = false;
        const model = custom ? studio.createHomeBird(surface, key, phase, custom)
            : studio.createHomeBird(surface, key, phase);
        bird = model;
        if (model.prepare) await model.prepare();
        if (retired) return;
        model.paint(firstPose === 'sleep' ? 3.56 : 0);
        live.value = true;
        if (firstPose !== 'live') return;
        resize = new ResizeObserver(() => { resized = true; });
        resize.observe(surface);
        const start = performance.now();
        function draw(now: number) {
            if (retired) return;
            try {
                if (resized) {
                    size();
                    resized = false;
                }
                model.paint(Math.max(0, now - start) / 1000);
                frame = requestAnimationFrame(draw);
            } catch { stop(); }
        }
        frame = requestAnimationFrame(draw);
    } catch {
        // The matching portrait or cropped WebP stays usable without the local module or WebGL.
        stop();
    }
}, { flush: 'post' });
</script>

<template>
    <img v-if="picture" :key="picture" class="picture" :src="picture" alt="" draggable="false" @error="broken = picture" />
    <span v-else-if="animated || sleeping || !catalog.has(id)" ref="stage" class="strip stage" :class="{ resting: sleeping, animated, live }"
        :style="timing" aria-hidden="true">
        <img v-if="src && !catalog.has(id)" :key="src" :src="src" class="portrait" :class="{ resting: sleeping }" alt="" draggable="false" />
        <img v-else-if="src" :key="src" :src="src" class="strip" :class="{ resting: sleeping, animated }" alt="" draggable="false" />
        <canvas v-if="render" :key="id + '-' + pose" ref="canvas" />
    </span>
    <img v-else :key="src" :src="src" class="strip" alt="" draggable="false" />
</template>

<style scoped>
.stage { position: relative; display: block; }
.stage > img, .stage > canvas { display: block; width: 100%; height: 100%; }
.stage > canvas { position: absolute; inset: 0; pointer-events: none; }
.stage:not(.live) > canvas, .stage.live > img { visibility: hidden; }
.stage.live > img.strip { animation: none; }
img.picture { object-fit: contain !important; object-position: center !important; }
/* The two 96px headshots end at the shoulders. Frame one as an avatar even
   while the model prepares or when only the legacy portrait is available. */
.stage > img.portrait {
    position: absolute;
    inset: 0;
    margin: auto;
    max-width: 56px;
    max-height: 56px;
    border-radius: 50%;
    object-fit: cover !important;
    object-position: 0% 50% !important;
}
img.portrait.resting { object-position: 100% 50% !important; }
/* Every catalog image has eleven square poses. Crop from first paint, even when
   switching to a cached image. Step the pose independently of theme image rules. */
img.strip {
    user-select: none;
    aspect-ratio: 1;
    object-fit: cover !important;
    object-position: var(--bird-pose) 50% !important;
    --bird-pose: 0%;
}
.strip.resting { --bird-pose: 90%; }
@media (prefers-reduced-motion: no-preference) {
    img.strip.animated { animation: idle var(--idle) step-end var(--delay) infinite; }
    img.strip.animated.resting { animation: sleep var(--breath) step-end var(--delay) infinite; }
}
@keyframes idle {
    0%, 12%, 28%, 41%, 43%, 66%, 83%, 100% { --bird-pose: 0%; }
    /* Blink, including an occasional double blink. */
    11%, 11.7%, 40%, 40.7%, 42%, 42.7%, 82%, 82.7% { --bird-pose: 10%; }
    11.3%, 40.3%, 42.3%, 82.3% { --bird-pose: 20%; }
    /* Glance to either side, returning through the same poses. */
    22%, 27.5% { --bird-pose: 30%; }
    22.5%, 27% { --bird-pose: 40%; }
    23% { --bird-pose: 50%; }
    59%, 65.5% { --bird-pose: 60%; }
    59.5%, 65% { --bird-pose: 70%; }
    60% { --bird-pose: 80%; }
}
@keyframes sleep {
    0%, 100% { --bird-pose: 90%; }
    45% { --bird-pose: 100%; }
}
</style>
