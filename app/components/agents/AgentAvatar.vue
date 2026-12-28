<script lang="ts">
export type AgentMood = 'thinking' | 'working' | 'waiting' | 'attention' | 'finished' | 'error';

// One observer for an entire conversation list. CSS preserves each bird's
// current pose while its row is scrolled out of view.
let visibility: IntersectionObserver | undefined;
const vBirdVisibility = {
    mounted(el: HTMLElement) {
        if (typeof IntersectionObserver === 'undefined') return;
        visibility ??= new IntersectionObserver(entries => {
            for (const entry of entries) entry.target.classList.toggle('offscreen', !entry.isIntersecting);
        });
        visibility.observe(el);
    },
    unmounted(el: HTMLElement) { visibility?.unobserve(el); },
};
</script>

<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { harnessName } from '~~/shared/agents/names';
import type { BirdPreference } from '~~/shared/agents/types';
import AgentBirdPortrait from './AgentBirdPortrait.vue';
import { activeBird, baseBird, displayedBird, preferredPhoto } from './birds';

const props = withDefaults(defineProps<{
    agentKey: string;
    /** The agent's own picture, which it sent itself. Anything but a small one gives way to the bird. */
    avatar?: string;
    bird?: BirdPreference;
    size?: 'sm' | 'md' | 'tab';
    sleeping?: boolean;
    mood?: AgentMood;
    hideHarness?: boolean;
}>(), { size: 'md' });

const harness = computed(() => props.size === 'md' && !props.hideHarness
    ? harnessName(props.agentKey)
    : undefined);

// One request for the entire strip, independent of which agents are connected.
const logoPosition = computed(() => props.agentKey === 'codex' ? '0%' : props.agentKey === 'hermes' ? '50%' : '100%');

const base = computed(() => '/agent-birds/' + baseBird(props.agentKey) + '-poses.webp');
const custom = computed(() => displayedBird(activeBird(props.bird)));
const broken = ref<string>();
const picture = computed(() => props.avatar === broken.value ? undefined : preferredPhoto(props.avatar, props.bird));

// Each occurrence needs its own clock, even across several rows for one agent.
// Vue IDs stay stable through hydration and re-renders. Spread adjacent IDs
// around the cycle so neighboring birds start in different poses.
let seed = 0;
for (const char of useId()) seed = (Math.imul(seed, 31) + char.charCodeAt(0)) >>> 0;
const phase = (Math.imul(seed, 0x9e3779b1) >>> 0) / 2 ** 32;
const timing = {
    '--offset': `-${(phase * 22).toFixed(3)}s`,
    '--idle': `${(19 + (seed % 43) * 0.13).toFixed(2)}s`,
    '--breath': `${(3.2 + (seed % 17) * 0.09).toFixed(2)}s`,
};
</script>

<template>
    <span v-bird-visibility class="agent-avatar" :data-mood="sleeping ? undefined : mood" :class="[`agent-avatar--${size}`, { sleeping, curious: seed % 2, pictured: picture, still: bird?.animated === false }]"
        :style="timing" aria-hidden="true">
        <img v-if="picture" class="picture" :src="picture" alt="" draggable="false" decoding="async" @error="broken = picture" />
        <AgentBirdPortrait v-else-if="custom" :key="custom.id" class="bird" :bird="custom" :fallback="base" :animated="bird?.animated" />
        <span v-else class="bird" :style="{ backgroundImage: `url(${base})` }" />
        <svg v-if="sleeping" class="dream" viewBox="0 0 40 40" fill="none" stroke="currentColor"
            stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round">
            <path class="small-z" d="M25 10h4l-4 4h4" />
            <path class="big-z" d="M31 2h6l-6 6h6" />
        </svg>
        <span v-if="harness" class="harness-badge" :title="harness">
            <span class="harness-logo" :style="{ backgroundPositionX: logoPosition }" />
        </span>
    </span>
</template>

<style scoped>
.agent-avatar {
    position: relative;
    display: block;
    flex: none;
    width: 40px;
    height: 40px;
}
.agent-avatar--md { container: agent-avatar / inline-size; }
.harness-badge {
    display: none;
    position: absolute;
    right: -3px;
    bottom: -4px;
    width: clamp(16px, 50cqi, 20px);
    aspect-ratio: 1;
    border-radius: 50%;
    background: white;
    box-shadow: 0 0 0 2px var(--md-surface, Canvas);
}
.harness-logo {
    position: absolute;
    inset: 1px;
    background: url(/agent-harnesses/badges.svg) 0 center / 300% 100% no-repeat;
}
@container agent-avatar (min-width: 32px) {
    .harness-badge { display: block; }
}
.agent-avatar--sm { width: 21px; height: 21px; }
.agent-avatar--tab { width: 100%; height: 100%; }

/* 41 square poses per strip. Each step is 100% / 40 of the available travel.
   Frames 0–4 blink, 5–13 tilt left, 14–22 look up, 23–30 nod,
   31–34 inhale, 35–40 sleep. Each awake sequence starts at rest. */
.bird {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: 50%;
    background-size: 4100% 100%;
    background-repeat: no-repeat;
    --first: 12.5%;
    --second: 35%;
}
.picture {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: 50%;
    object-fit: cover;
    transition: opacity var(--app-motion-duration-fast, 100ms), filter var(--app-motion-duration-fast, 100ms);
}
/* It can't close its eyes, so it fades behind the Zs. */
.sleeping .picture { opacity: 0.45; filter: grayscale(1); }
.pictured .dream { color: var(--md-on-surface, currentColor); }
.curious .bird { --first: 35%; --second: 12.5%; }
.sleeping .bird { background-position-x: 87.5%; }
.dream {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    overflow: visible;
    color: var(--md-on-surface-variant, currentColor);
    pointer-events: none;
}
.agent-avatar--tab .small-z, .agent-avatar--sm .small-z { display: none; }
.agent-avatar--tab .big-z, .agent-avatar--sm .big-z {
    transform-origin: 37px 2px;
    transform: scale(1.55);
}

@media (prefers-reduced-motion: no-preference) {
    .bird { animation: idle var(--idle) step-end var(--offset) infinite; }
    [data-mood="thinking"] .bird:not(.portrait) { animation: ponder 5s step-end var(--offset) infinite; }
    [data-mood="working"] .bird:not(.portrait) { animation: focus 3.4s step-end var(--offset) infinite; }
    [data-mood="waiting"] .bird:not(.portrait) { animation: focus 6s step-end var(--offset) infinite; }
    [data-mood="attention"] .bird:not(.portrait) { animation: tilt 6s step-end infinite; }
    [data-mood="error"] .bird:not(.portrait) { animation: lower 600ms steps(5) forwards; }
    [data-mood="finished"] .bird { animation: bounce 530ms ease-out, idle var(--idle) step-end var(--offset) infinite; }
    .sleeping .bird { animation: sleep var(--breath) step-end var(--offset) infinite; }
    .dream { animation: drift var(--breath) ease-in-out var(--offset) infinite; }
}
.agent-avatar.still .bird, .agent-avatar.still .dream { animation: none; }
.agent-avatar.offscreen .bird, .agent-avatar.offscreen .dream { animation-play-state: paused; }
@keyframes ponder {
    0%, 100% { background-position-x: 35%; }
    10% { background-position-x: 35%; animation-timing-function: steps(8); }
    16% { background-position-x: 55%; }
    46% { background-position-x: 55%; animation-timing-function: steps(8); }
    52% { background-position-x: 35%; }
}
@keyframes focus {
    0%, 100% { background-position-x: 77.5%; animation-timing-function: steps(3); }
    45% { background-position-x: 85%; animation-timing-function: steps(3); }
    92% { background-position-x: 77.5%; }
    93% { background-position-x: 0%; animation-timing-function: steps(4); }
    96% { background-position-x: 10%; animation-timing-function: steps(4); }
    99% { background-position-x: 0%; }
}
@keyframes tilt {
    0% { background-position-x: 12.5%; animation-timing-function: steps(8); }
    5% { background-position-x: 32.5%; }
    34% { background-position-x: 32.5%; animation-timing-function: steps(8); }
    39%, 100% { background-position-x: 12.5%; }
}
@keyframes lower {
    from { background-position-x: 57.5%; }
    to { background-position-x: 70%; }
}
@keyframes bounce {
    0%, 100% { transform: translateY(0); }
    30% { transform: translateY(-10%); }
    65% { transform: translateY(2%); }
}
.bird.waiting { background-color: color-mix(in srgb, currentColor 6%, transparent); }
.bird.portrait { background-size: 200% 100%; animation: none; }
.sleeping .bird.portrait { background-position-x: 100%; animation: none; }
@keyframes idle {
    /* Two glances with different holds. Step directly between neutral frames. */
    0%, 56% { background-position-x: 77.5%; animation-timing-function: steps(3); }
    6%, 62% { background-position-x: 85%; animation-timing-function: steps(3); }
    12%, 68% { background-position-x: 77.5%; }
    14% { background-position-x: var(--first); animation-timing-function: steps(8); }
    16% { background-position-x: calc(var(--first) + 20%); }
    19% { background-position-x: calc(var(--first) + 20%); animation-timing-function: steps(8); }
    21.5% { background-position-x: var(--first); }
    40% { background-position-x: 57.5%; animation-timing-function: steps(7); }
    41.4% { background-position-x: 75%; animation-timing-function: steps(7); }
    43% { background-position-x: 57.5%; }
    76% { background-position-x: var(--second); animation-timing-function: steps(8); }
    78% { background-position-x: calc(var(--second) + 20%); }
    80% { background-position-x: calc(var(--second) + 20%); animation-timing-function: steps(8); }
    82% { background-position-x: var(--second); }
    /* Occasional double blink. */
    23%, 52%, 53.5%, 91% { background-position-x: 0%; animation-timing-function: steps(4); }
    23.4%, 52.4%, 53.9%, 91.4% { background-position-x: 10%; animation-timing-function: steps(4); }
    24.1%, 53.1%, 54.6%, 92.1%, 100% { background-position-x: 0%; }
}
@keyframes sleep {
    0%, 100% { background-position-x: 87.5%; animation-timing-function: steps(5); }
    44% { background-position-x: 100%; animation-timing-function: steps(5); }
}
@keyframes drift {
    0%, 100% { transform: translateY(4%); opacity: 0.65; }
    50% { transform: translateY(-4%); opacity: 1; }
}
</style>
