<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { usePreferredReducedMotion } from '@vueuse/core';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useIcon } from '~/composables/useIcon';
import type { AgentBinding, BirdChoice } from '~~/shared/agents/types';
import { birdGenerator, type Hatch } from './bird-generator';
import AgentAvatar from './AgentAvatar.vue';
import { activeBird, agentPhoto, baseBird, displayedBird, eggPortrait, eggStrip, findBird, loadBirdImage } from './birds';

const props = defineProps<{ binding: AgentBinding }>();
const emit = defineEmits<{ done: [] }>();
const session = useAgentSession();
const check = useIcon('ui.check');
const motion = usePreferredReducedMotion();
const photo = computed(() => agentPhoto(props.binding.avatar));
const saved = computed(() => displayedBird(props.binding.bird?.lastHatch));
const base = computed(() => baseBird(props.binding.agentKey));
const selected = computed(() => {
    const id = activeBird(props.binding.bird);
    if (id && displayedBird(id)) return id === base.value ? 'base' : id;
    const mode = props.binding.bird?.mode;
    return photo.value && (!mode || mode === 'auto') ? 'auto' : 'base';
});
const presets = computed(() => new Set(session.state.birdPresetIds));
type Tile = { id: string; name: string; choice: BirdChoice; portrait?: string };
const tiles = computed(() => {
    const result: Tile[] = [{ id: 'base', name: 'Default', portrait: findBird(base.value)?.portrait, choice: { kind: 'base' } }];
    if (photo.value) result.push({ id: 'auto', name: 'Photo', choice: { kind: 'auto' } });
    const last = saved.value;
    if (last && (!last.portrait || session.state.birdIds?.includes(last.id))) {
        result.push({ ...last, choice: { kind: 'hatched', id: last.id } });
    }
    for (const id of presets.value) {
        if (id === base.value || id === last?.id) continue;
        const bird = findBird(id);
        if (bird) result.push({ ...bird, choice: { kind: 'preset', id } });
    }
    return result;
});
const generator = birdGenerator(props.binding.bird?.lastHatch);
const preview = ref<Hatch>();
const name = computed(() => displayedBird(preview.value?.id)?.name);
const phase = ref<'choose' | 'loading' | 'reveal' | 'preview'>('choose');
const saving = ref(false);
const error = ref('');
const actions = ref<HTMLElement>();
const hatchButton = ref<HTMLButtonElement>();
let draw = 0;
let closed = false;
let exporting = false;
onBeforeUnmount(() => {
    closed = true;
    if (!exporting) generator.close();
});

function back() {
    if (saving.value) return;
    if (phase.value === 'choose') {
        emit('done');
        return;
    }
    draw++;
    generator.close();
    preview.value = undefined;
    phase.value = 'choose';
    error.value = '';
    void nextTick(() => hatchButton.value?.focus());
}
defineExpose({ back });

async function finish() {
    phase.value = 'preview';
    await nextTick();
    actions.value?.querySelector('button')?.focus({ preventScroll: true });
}

watch(motion, value => {
    if (value === 'reduce' && phase.value === 'reveal') void finish();
});

async function hatch() {
    if (saving.value || phase.value === 'loading' || phase.value === 'reveal') return;
    const current = ++draw;
    phase.value = 'loading';
    error.value = '';
    preview.value = undefined;
    let candidate: Hatch;
    const animation = motion.value === 'reduce' ? false : loadBirdImage(eggStrip).then(() => true, () => false);
    try {
        candidate = await generator.preview();
        await loadBirdImage(candidate.portrait);
    } catch {
        if (closed || current !== draw) return;
        phase.value = 'choose';
        error.value = 'Couldn’t hatch a bird here. Try again or choose a preset.';
        return;
    }
    // A slow shell download shouldn't hold an already decoded bird hostage.
    const animate = animation && await Promise.race([
        animation,
        new Promise<false>(resolve => setTimeout(() => resolve(false), 1200)),
    ]);
    if (closed || current !== draw) return;
    preview.value = candidate;
    if (animate && motion.value !== 'reduce') phase.value = 'reveal';
    else await finish();
}

async function choose(choice: BirdChoice) {
    if (saving.value) return;
    saving.value = true;
    error.value = '';
    const result = await session.chooseBird(props.binding.id, choice);
    if (result.ok && choice.kind === 'hatched' && choice.art) {
        exporting = true;
        const { recipe } = choice.art;
        void session.finishBird(props.binding.id, choice.id, () => generator.animate(recipe));
    }
    if (closed) return;
    saving.value = false;
    if (result.ok) emit('done');
    else error.value = result.error;
}
</script>

<template>
    <div class="bird-settings" @keydown.esc.stop.prevent="back">
        <div v-if="phase === 'choose'" class="flock">
            <button v-if="session.state.canHatch" ref="hatchButton" @pointerenter="generator.warm" @focus="generator.warm" type="button" data-hatch :disabled="saving" @click="hatch">
                <img class="face egg" :src="eggPortrait" alt="" draggable="false" />
                Hatch
            </button>
            <button v-for="tile in tiles" :key="tile.id" type="button" :disabled="saving"
                :data-bird="tile.id" :aria-pressed="selected === tile.id" @click="choose(tile.choice)">
                <span class="face">
                    <img v-if="tile.portrait" :src="tile.portrait" loading="lazy" decoding="async" alt="" draggable="false" />
                    <AgentAvatar v-else-if="tile.choice.kind === 'hatched'" :agent-key="binding.agentKey" size="tab"
                        :bird="{ mode: 'hatched', lastHatch: tile.id }" />
                    <AgentAvatar v-else :agent-key="binding.agentKey" size="tab" :avatar="photo" />
                </span>
                <span :class="{ compact: tile.name.length > 10 }">{{ tile.name }}</span>
                <UIcon v-if="selected === tile.id" :name="check" class="chosen size-3.5" />
            </button>
        </div>
        <div v-else class="hatch">
            <div class="stage" :class="{ playing: phase === 'reveal' }" aria-hidden="true">
                <img v-if="phase === 'loading'" class="warming absolute inset-0 size-full" :src="eggPortrait" alt="" />
                <div v-if="preview" class="hatchling" :style="{ backgroundImage: 'url(' + preview.portrait + ')' }" />
                <div v-if="phase === 'reveal'" class="shell" :style="{ backgroundImage: 'url(' + eggStrip + ')' }"
                    @animationend.self="finish" />
            </div>
            <strong role="status">{{ phase === 'preview' ? name : 'Hatching…' }}</strong>
        </div>
        <div v-if="phase !== 'choose'" ref="actions" class="flex min-h-24 flex-col gap-1 p-2">
            <UButton v-if="phase === 'preview' && preview" block :disabled="saving" :loading="saving"
                @click="choose({ kind: 'hatched', id: preview.id, art: { recipe: preview.recipe, portrait: preview.portrait } })">
                {{ saved ? 'Replace ' + saved.name : 'Keep ' + name }}
            </UButton>
            <UButton v-if="phase === 'reveal'" block color="neutral" variant="ghost" @click="finish">Skip</UButton>
            <UButton v-else-if="phase === 'preview'" block variant="ghost"
                :disabled="saving" data-hatch @click="hatch">Hatch again</UButton>
        </div>
        <p v-if="error" role="alert" class="sticky bottom-0 bg-(--md-surface) p-2 text-sm text-error">{{ error }}</p>
    </div>
</template>

<style scoped>
.bird-settings { container-type: inline-size; }
.flock {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 0.375rem 0.25rem;
    padding: 0.125rem;
}
@container (max-width: 296px) {
    .flock { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
.flock button {
    position: relative;
    display: flex;
    align-items: center;
    flex-direction: column;
    gap: 0.375rem;
    border-radius: var(--md-border-radius-medium, 0.875rem);
    padding: 0.5rem 0.125rem;
    font-size: 0.8125rem;
    font-weight: 500;
    line-height: 1.1rem;
    overflow-wrap: anywhere;
}
.compact { font-size: 0.6875rem; letter-spacing: -0.02em; }
.flock button:hover { background: var(--md-surface-hover); }
.flock button[aria-pressed=true] { background: color-mix(in srgb, var(--md-primary) 10%, transparent); }
.flock button:focus-visible { outline: 2px solid var(--md-focus-ring, var(--md-primary)); }
.chosen { position: absolute; inset-block-start: 0.375rem; inset-inline-end: 0.375rem; color: var(--md-primary); }
.face { width: min(3.25rem, 80%); aspect-ratio: 1; border-radius: 50%; overflow: hidden; }
.face img { width: 200%; max-width: none; height: 100%; }
.egg { transform: scale(1.26); }
.hatch { text-align: center; padding-block-end: 0.5rem; }
.stage { width: min(100%, 11rem, 34dvh); aspect-ratio: 1; margin: auto; position: relative; }
.hatchling, .shell { position: absolute; background-repeat: no-repeat; }
.hatchling { inset: 19%; border-radius: 50%; background-size: 200% 100%; }
.shell {
    inset: 0;
    background-size: 3200% 100%;
    animation: burst 1.2s steps(31, end) both;
}
@media (prefers-reduced-motion: no-preference) {
    .warming { animation: wobble 0.6s ease-in-out infinite; transform-origin: 50% 80%; }
}
@keyframes wobble {
    25% { transform: rotate(-7deg); }
    65% { transform: rotate(6deg); }
}
.playing .hatchling { animation: emerge 1.2s both; }
@keyframes burst {
    0% { background-position-x: 0; }
    85% { opacity: 1; }
    100% { background-position-x: 100%; opacity: 0; }
}
@keyframes emerge {
    0%, 45% { opacity: 0; transform: translateY(35%) scale(0.2) rotate(-10deg); }
    48% { opacity: 1; }
    68% { transform: translateY(-9%) scale(1.06) rotate(4deg); }
    84% { transform: translateY(2%) scale(0.98) rotate(-1deg); }
    100% { transform: none; }
}
</style>
