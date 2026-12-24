<script setup lang="ts">
/** The top of the Agents page on a linked device, and all of it until there are chats to show. */
import { computed, ref, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import LinkedLinking from './LinkedLinking.vue';
import LinkedNotice from './LinkedNotice.vue';
import LinkedUnlock from './LinkedUnlock.vue';

const device = useLinkedDevice()!;
const session = useAgentSession();
const iconLock = useIcon('ui.lock');
const unlocking = ref(false);
watch(() => device.covered, covered => { if (!covered) unlocking.value = false; });
/** Setting up and a locked-away list ask straight away. An ordinary lock waits to be asked. */
const asking = computed(() => session.state.readingLocked || device.lock?.state === 'setup' ||
    device.lock?.state === 'blocked' || unlocking.value);
const unlinked = computed(() => device.saved === null && device.linking.step !== 'code');
const trying = ref(false);
async function tryAgain() {
    trying.value = true;
    await session.connect();
    trying.value = false;
}
</script>

<template>
    <LinkedLinking v-if="unlinked || device.linking.step !== 'ready'" />
    <template v-else>
        <LinkedNotice v-if="device.problem" class="mb-2" tone="warning" :text="device.problem" action="Try again"
            :busy="trying" @act="tryAgain" />
        <div v-else-if="device.covered || session.state.readingLocked" class="linked-sidebar__lock">
            <LinkedUnlock v-if="asking" :now="unlocking" :title="session.state.readingLocked ? 'Unlock to read and send' : 'Unlock to send'" />
            <template v-else>
                <UIcon :name="iconLock" class="size-4 shrink-0" aria-hidden="true" />
                <span class="linked-sidebar__text">Locked. You can still read.</span>
                <UButton size="sm" variant="soft" color="neutral" class="linked-sidebar__button" data-unlock
                    @click="unlocking = true">Unlock</UButton>
            </template>
        </div>
    </template>
</template>

<style scoped>
.linked-sidebar__lock {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
    padding: 0.625rem 0.75rem;
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
    background: var(--md-surface);
    color: var(--md-on-surface);
    font-size: 0.8125rem;
}
.linked-sidebar__text { flex: 1; min-width: 8rem; }
.linked-sidebar__button { min-height: 2.25rem; }
/* In the base layer so it beats the app's smaller height for every button on a phone. */
@media (pointer: coarse) {
    @layer base { .linked-sidebar__button { min-height: calc(44px / var(--app-ui-zoom, 1)) !important; } }
}
</style>
