<script setup lang="ts">
/** Several agents of one product behind one button, which opens a list in place to choose which to add. */
import { computed, inject, nextTick, ref, useId, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { agentListCopy } from '~~/shared/agents/copy';
import AgentAvatar from './AgentAvatar.vue';
import AgentProviderLogo, { inAddAgent } from './AgentProviderLogo.vue';
import { preferredPhoto } from './birds';
import type { ConnectCard } from './connect-rows';
import './agent-rows.css';
import './connect-row.css';

const showLogos = inject(inAddAgent, false);
const props = defineProps<{
    product: string;
    picker?: boolean;
    cards: ConnectCard[];
    /** Others of this product are already connected, so this is only a quiet offer. */
    more?: boolean;
    open: boolean;
    disabled?: boolean;
    unticked: readonly string[];
    adding: readonly string[];
    added: readonly string[];
    /** Only these are left after the others were added. */
    failed?: readonly string[];
    errors: Record<string, string>;
}>();
const emit = defineEmits<{
    open: [];
    cancel: [];
    tick: [ids: string[], on: boolean];
    add: [cards: ConnectCard[]];
}>();
/** An agent that isn't ready yet, shown with its own way there. */
defineSlots<{ unready(props: { card: ConnectCard }): unknown }>();

const selecting = ref(false);
const multiple = computed(() => selecting.value || !!props.failed);

const ids = useId();
const iconBusy = useIcon('ui.loading');
const iconAdded = useIcon('ui.check');
const iconNext = useIcon('ui.chevron.right');
const iconCollapse = useIcon('ui.chevron.up');
const busy = computed(() => props.adding.length > 0);
const shown = computed(() => props.failed ? props.cards.filter(card => props.failed!.includes(card.id)) : props.cards);
const ready = computed(() => shown.value.filter(card => card.status === 'ready'));
const ticked = computed(() => ready.value.filter(card => !props.unticked.includes(card.id)));
const addLabel = computed(() => props.failed ? 'Try again'
    : multiple.value ? agentListCopy.add(ticked.value.length, ticked.value[0]?.name)
        : `Add all (${ready.value.length})`);
const title = computed(() => props.more ? agentListCopy.more(props.cards.length, props.product) : props.product);

const root = ref<HTMLElement>();
/** The keyboard follows into the list and back to the button, unless it has gone somewhere else since. */
watch(() => props.open, async open => {
    selecting.value = false;
    const held = document.activeElement;
    if (!root.value?.contains(held) && !(open && held?.contains(root.value!))) return;
    await nextTick();
    const inside = root.value?.querySelector<HTMLElement>(open
        ? 'input:enabled, .connect-group__list button' : '[data-open-list]');
    inside?.focus({ preventScroll: true });
    if (open) inside?.scrollIntoView?.({ block: 'nearest' });
});

async function selectMultiple() {
    emit('tick', ready.value.map(card => card.id), false);
    selecting.value = true;
    await nextTick();
    root.value?.querySelector<HTMLInputElement>('input:enabled')?.focus();
}
function submit() {
    const cards = multiple.value ? ticked.value : ready.value;
    if (cards.length && !busy.value && !props.disabled) emit('add', cards);
}
/** Closes the list, not the dialog around it. */
function escape(event: KeyboardEvent) {
    if (busy.value) return;
    event.stopPropagation();
    event.preventDefault();
    emit('cancel');
}
</script>

<template>
    <section ref="root" class="connect-row connect-group" :class="{ 'connect-group--more': more }" :aria-labelledby="`${ids}-title`">
        <header class="connect-row__header" :class="{ 'agent-wide-row': !disabled && !busy }">
            <AgentProviderLogo v-if="!more && showLogos" class="connect-row__avatar" :provider="cards[0]!.agentKey" />
            <AgentAvatar v-else-if="!more" class="connect-row__avatar" :agent-key="cards[0]!.agentKey" />
            <h3 :id="`${ids}-title`" class="connect-row__title">{{ title }}</h3>
            <p v-if="!more" class="connect-row__summary">{{ agentListCopy.count(cards.length) }}</p>
            <UButton size="sm" :color="open || more ? 'neutral' : 'primary'" :variant="open ? 'ghost' : 'soft'"
                class="connect-row__action connect-group__open" data-open-list :aria-expanded="open"
                :aria-controls="open ? `${ids}-list` : undefined"
                :aria-label="open ? `Collapse ${title}` : more ? `Add ${title}` : `Connect ${product}, ${agentListCopy.count(cards.length)}`"
                :disabled="busy || (!open && disabled)" @click="open ? emit('cancel') : emit('open')">
                <UIcon v-if="open" :name="iconCollapse" class="size-4" aria-hidden="true" />
                <template v-else>
                    {{ more ? 'Add' : 'Connect' }}
                    <UIcon v-if="picker && !more" :name="iconNext" class="picker-group-chevron dashboard-list-chevron" aria-hidden="true" />
                </template>
            </UButton>
        </header>

        <form v-if="open" :id="`${ids}-list`" class="connect-group__form" :aria-labelledby="`${ids}-title`" :aria-busy="busy"
            @submit.prevent="submit" @keydown.esc="escape">
            <ul class="connect-group__list scrollbars overscroll-contain">
                <li v-for="card in shown" :key="card.id">
                    <slot v-if="card.status !== 'ready'" name="unready" :card="card" />
                    <component :is="multiple ? 'label' : 'button'" v-else class="connect-group__pick" :data-pick="card.id"
                        :type="multiple ? undefined : 'button'" :disabled="!multiple && (disabled || busy)"
                        :aria-label="multiple ? undefined : `Connect ${card.name}`"
                        @click="!multiple && !busy && !disabled && emit('add', [card])">
                        <span class="connect-group__picture">
                            <AgentProviderLogo v-if="showLogos && !preferredPhoto(card.avatar, card.bird)" :provider="card.agentKey" />
                            <AgentAvatar v-else :agent-key="card.agentKey" :avatar="card.avatar" :bird="card.bird" size="tab" />
                        </span>
                        <span class="connect-group__who">
                            <span :title="card.name" class="connect-group__name">{{ card.name }}</span>
                            <span v-if="errors[card.id]" :id="`${ids}-${card.id}`" class="connect-group__error">{{ errors[card.id] }}</span>
                        </span>
                        <span v-if="!multiple && !adding.includes(card.id)" class="text-sm">Connect</span>
                        <span v-else class="connect-group__box">
                            <UIcon v-if="added.includes(card.id)" :name="iconAdded" class="connect-group__added" />
                            <UIcon v-else-if="adding.includes(card.id)" :name="iconBusy" class="connect-group__busy" />
                            <input v-if="multiple" type="checkbox" :checked="ticked.includes(card)" :disabled="busy || disabled" :class="{ invisible: adding.includes(card.id) }"
                                :aria-describedby="errors[card.id] ? `${ids}-${card.id}` : undefined"
                                @change="emit('tick', [card.id], ($event.target as HTMLInputElement).checked)" />
                        </span>
                    </component>
                </li>
            </ul>
            <div class="connect-group__foot">
                <UButton v-if="!multiple && ready.length > 1" type="button" color="neutral" variant="link" size="sm" class="-ms-3"
                    data-select-multiple :disabled="busy || disabled" @click="selectMultiple">Select multiple</UButton>
                <UButton v-else-if="multiple && ready.length > 1" type="button" color="neutral" variant="link" size="sm" class="-ms-3" data-tick-all :disabled="busy || disabled"
                    @click="emit('tick', ready.map(card => card.id), !ticked.length)">{{ ticked.length ? 'Clear' : 'Select all' }}</UButton>
                <span class="flex-1" />
                <UButton type="button" color="neutral" variant="ghost" size="sm" data-cancel-list :disabled="busy" @click="emit('cancel')">Cancel</UButton>
                <UButton v-if="multiple || ready.length > 1" type="submit" color="primary" size="sm" class="connect-group__add" data-add-agents :title="ticked.length === 1 ? addLabel : undefined"
                    :loading="busy" :disabled="busy || disabled || (multiple && !ticked.length)"><span class="truncate">{{ addLabel }}</span></UButton>
            </div>
        </form>
    </section>
</template>

<style scoped>
/* The whole row opens the list. */
.connect-row .connect-group__open { position: static; scale: none !important; }
.connect-group__open::after { content: ''; position: absolute; inset: 0; cursor: pointer; }
.connect-group__open:disabled::after { cursor: default; }
/* A quiet line that belongs to the connected agents above it. */
.connect-group--more { padding-top: 0; border-top: 0 !important; }
.connect-group--more .connect-row__header { grid-template: 'title action' 2.75rem / minmax(0, 1fr) auto; min-height: 0; padding-inline-start: 52px; }
.connect-group--more .connect-row__title { align-self: center; font-size: 0.875rem; font-weight: 400; color: var(--md-on-surface-variant); }

.connect-group__form { display: flex; flex-direction: column; gap: 0.75rem; }
/* Long lists scroll here, so the button stays in sight; half a row shows there are more. The rows' highlight reaches past the words. */
.connect-group__list { display: flex; flex-direction: column; max-height: min(22.5rem, 48dvh); margin: 0 -0.5rem; padding: 0; overflow-y: auto; list-style: none; }
.connect-group__list > li { flex: none; padding-inline: 0.5rem; border-radius: var(--md-border-radius-small); }
.connect-group__pick { display: flex; align-items: center; gap: 1rem; min-height: 3rem; margin-inline: -0.5rem; padding: 0.375rem 0.5rem 0.375rem calc(0.5rem + 4px); border-radius: inherit; cursor: pointer; }
button.connect-group__pick { width: calc(100% + 1rem); text-align: start; }
.connect-group__pick:disabled, .connect-group__pick:has(input:disabled) { cursor: default; }
@media (hover: hover) { .connect-group__pick:enabled:hover, .connect-group__pick:has(input:enabled):hover { background: var(--md-surface-hover); } }
.connect-group__pick:focus-visible, .connect-group__pick:has(input:focus-visible) { outline: var(--app-focus-ring-width) solid var(--md-focus-ring); outline-offset: calc(-1 * var(--app-focus-ring-width)); }
.connect-group__picture > * { width: 100%; height: 100%; }
.connect-group__picture { flex: none; width: 32px; height: 32px; }
.connect-group__who { display: flex; min-width: 0; flex: 1; flex-direction: column; }
.connect-group__name { overflow: hidden; font-size: 0.9375rem; font-weight: 500; line-height: 1.3; text-overflow: ellipsis; white-space: nowrap; }
.connect-group__error { font-size: 0.8125rem; line-height: 1.35; color: var(--md-error); overflow-wrap: anywhere; }
.connect-group__box { position: relative; display: grid; flex: none; width: 1.25rem; height: 1.25rem; place-items: center; }
.connect-group__box > * { grid-area: 1 / 1; }
.connect-group__box input { width: 1.125rem; height: 1.125rem; accent-color: var(--md-primary); cursor: inherit; outline: none; }
.connect-group__added, .connect-group__busy { width: 1.125rem; height: 1.125rem; }
.connect-group__added { color: var(--md-primary); }
.connect-group__busy { color: var(--md-on-surface-variant); }
.connect-group__foot { display: flex; align-items: center; gap: 0.5rem; }
/* Room for the spinner, so Cancel doesn't move when adding starts. */
.connect-group__add { flex: 0 1 10rem; min-width: 0; min-height: 2.25rem; justify-content: center; }
@container (max-width: 21rem) {
    .connect-group__foot { gap: 0.25rem; }
    .connect-group__foot button { padding-inline: 0.5rem; }
}
@media (prefers-reduced-motion: no-preference) {
    .connect-group__form { animation: connect-group-open var(--app-motion-duration-fast, 150ms) var(--app-motion-easing-standard, ease); }
    .connect-group__busy { animation: connect-group-busy 1s linear infinite; }
}
@keyframes connect-group-open { from { opacity: 0; } }
@keyframes connect-group-busy { to { transform: rotate(360deg); } }
</style>
