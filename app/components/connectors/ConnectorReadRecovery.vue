<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowReactive, watch } from 'vue';
import { canResumeConnectorRead, ownsInterruptedConnectorRead, resumeInterruptedConnectorRead,
    startConnectorReadSignIn } from '~/utils/connectors/cloud-client';
import { interruptedConnectorReads, interruptedReadKey, removeInterruptedConnectorRead, restoreInterruptedConnectorReads,
    setInterruptedConnectorRead, type PendingConnectorRead } from '~/utils/connectors/read-recovery';

const props = defineProps<{ target: HTMLElement | null; threadId?: string; loading: boolean; flushDraft: () => Promise<() => boolean> }>();
const emit = defineEmits<{ recovered: [threadId: string] }>();
const pending = computed(() => [...interruptedConnectorReads.values()]
    .filter(read => ownsInterruptedConnectorRead(read, props.threadId)));
const visible = computed(() => {
    const active = pending.value.filter(read => read.phase !== 'paused');
    return active.length ? active : pending.value.slice(-1);
});
defineExpose({ hasPending: computed(() => visible.value.length > 0) });
const opening = shallowReactive(new Set<string>());
const errors = shallowReactive(new Map<string, string>());
const signal = new AbortController();
let mounted = false;
let returned: URL | undefined;

function pause(read: PendingConnectorRead) {
    errors.delete(interruptedReadKey(read));
    setInterruptedConnectorRead({ ...read, phase: 'paused', nonce: undefined });
}

async function signIn(read: PendingConnectorRead) {
    const key = interruptedReadKey(read);
    opening.add(key);
    errors.delete(key);
    const prepareDraft = async () => {
        const saved = await props.flushDraft();
        return () => mounted && props.threadId === read.threadId && saved();
    };
    try { await startConnectorReadSignIn(read, prepareDraft); }
    catch (error) {
        if (interruptedConnectorReads.get(key)?.phase !== 'paused')
            errors.set(key, error instanceof Error ? error.message : 'Couldn’t open connector sign-in. Try again.');
    } finally { opening.delete(key); }
}

async function recover(read: PendingConnectorRead) {
    const key = interruptedReadKey(read);
    if (interruptedConnectorReads.get(key) !== read) return;
    errors.delete(key);
    const active: PendingConnectorRead = { ...read, phase: 'resuming', nonce: undefined };
    try {
        // Consume the callback before any async check. The saved call also
        // fences a second tab attempting to claim this same read.
        setInterruptedConnectorRead(active, { requireStorage: true });
    } catch {
        errors.set(key, 'Browser storage could not save this read. Free up storage and try again.');
        return;
    }
    try {
        await resumeInterruptedConnectorRead(active, signal.signal,
            () => props.threadId === active.threadId && location.pathname === '/chat/' + active.threadId);
        removeInterruptedConnectorRead(active);
        emit('recovered', active.threadId);
    } catch { pause(active); }
}

function checkReturn() {
    if (!mounted || !returned || props.loading) return;
    const url = returned;
    const nonce = url.searchParams.get('connector-read-recovery');
    const read = pending.value.find(read => read.phase === 'signing-in' && read.nonce === nonce &&
        url.pathname === '/chat/' + read.threadId);
    if (!read) return;
    returned = undefined;
    if (url.searchParams.get('connector-sign-in') === 'connected') void recover(read);
    else pause(read);
}

onMounted(() => {
    mounted = true;
    const url = new URL(location.href);
    if (url.searchParams.has('connector-read-recovery')) returned = url;
    restoreInterruptedConnectorReads();
    checkReturn();
});
watch([pending, () => props.loading], checkReturn);
onBeforeUnmount(() => {
    mounted = false;
    signal.abort();
});
</script>

<template>
    <Teleport v-if="target" :to="target">
        <section v-for="read in visible" :key="interruptedReadKey(read)" aria-label="Interrupted connector read" class="space-y-2 text-xs">
            <p role="status">
                <template v-if="read.phase === 'resuming'">Resuming the submitted read…</template>
                <template v-else-if="read.phase === 'paused'">The submitted read is paused.</template>
                <template v-else-if="canResumeConnectorRead(read)">{{ read.connectorName }} is signed in as {{ read.account }}.</template>
                <template v-else-if="read.phase === 'signing-in'">Waiting for {{ read.connectorName }} sign-in. If it didn’t open, try again.</template>
                <template v-else>{{ read.connectorName }} sign-in expired. Sign in as {{ read.account }} to finish this read.</template>
            </p>
            <p v-if="errors.has(interruptedReadKey(read))" role="alert">{{ errors.get(interruptedReadKey(read)) }}</p>
            <div v-if="read.phase === 'offered' || read.phase === 'signing-in'" class="flex flex-wrap gap-2">
                <UButton size="xs" variant="soft" color="primary" :loading="opening.has(interruptedReadKey(read))" :disabled="loading"
                    @click.stop="canResumeConnectorRead(read) ? recover(read) : signIn(read)">
                    {{ canResumeConnectorRead(read) ? 'Resume read' : 'Sign in and resume read' }}
                </UButton>
                <UButton size="xs" variant="ghost" color="neutral" @click.stop="pause(read)">Leave read paused</UButton>
            </div>
        </section>
    </Teleport>
</template>
