<template>
    <div role="status" class="workspace-bootstrap-status" :class="{ 'workspace-bootstrap-status--offset': offset && shown }">
        <div v-if="shown" class="workspace-bootstrap-status__body" data-testid="workspace-bootstrap-status"
            :class="{
                'workspace-bootstrap-status__body--active': status === 'syncing',
                'workspace-bootstrap-status__body--determinate': status === 'syncing' && recordProgress !== undefined,
                'workspace-bootstrap-status__body--paused': status !== 'syncing',
            }"
            :style="recordProgress === undefined ? undefined : { '--workspace-bootstrap-progress': `${recordProgress * 100}%` }">
            <div class="workspace-bootstrap-status__copy">
                <strong v-if="workspaceName" class="workspace-bootstrap-status__name">{{ workspaceName }}</strong>
                <span>{{ status === 'offline' ? 'Sync paused · resumes when online' : status === 'paused' ? 'Workspace sync paused' : finishing ? 'Finishing sync…' : 'Syncing this workspace…' }}</span>
            </div>
            <span v-if="status === 'syncing'" role="progressbar" aria-label="Workspace download"
                :aria-valuenow="recordProgress === undefined ? undefined : Math.floor(recordProgress * 100)"
                class="sr-only" />
            <button v-if="status !== 'syncing'" type="button" class="workspace-bootstrap-status__dismiss"
                aria-label="Dismiss sync status" @click="dismissed = true">
                <UIcon name="i-lucide-x" class="size-4" aria-hidden="true" />
            </button>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';

const props = defineProps<{
    status: 'syncing' | 'offline' | 'paused' | null;
    workspaceName?: string;
    recordProgress?: number;
    finishing?: boolean;
    offset?: boolean;
}>();

const dismissed = ref(false);
watch(() => props.status, () => { dismissed.value = false; }, { flush: 'sync' });
const shown = computed(() => Boolean(props.status && !dismissed.value));
defineExpose({ shown });
</script>

<style scoped>
.workspace-bootstrap-status { flex: none; }
.workspace-bootstrap-status--offset { margin-top: 46px; }
.workspace-bootstrap-status__body {
    position: relative;
    min-height: 36px;
    display: grid;
    align-items: center;
    background: var(--md-surface);
    color: var(--md-on-surface-variant);
    border-bottom: 1px solid var(--md-outline-variant);
}
.workspace-bootstrap-status__copy {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: flex-start;
    gap: 0 0.5rem;
    min-width: 0;
    padding: 0.25rem 0.75rem;
    font-size: 0.75rem;
    line-height: 1rem;
    text-align: start;
}
.workspace-bootstrap-status__body--paused .workspace-bootstrap-status__copy { padding-inline-end: 2.75rem; }
.workspace-bootstrap-status__name {
    color: var(--md-on-surface);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 100%;
}
.workspace-bootstrap-status__dismiss {
    position: absolute;
    inset-block: 0;
    inset-inline-end: 0;
    width: 44px;
    display: grid;
    place-items: center;
    cursor: pointer;
}
.workspace-bootstrap-status__dismiss:hover { background: var(--md-surface-hover); }
.workspace-bootstrap-status__dismiss:focus-visible {
    outline: 2px solid var(--md-focus-ring, var(--md-primary));
    outline-offset: -3px;
}
.workspace-bootstrap-status__body--active::after {
    content: '';
    position: absolute;
    inset-inline: 0;
    bottom: -1px;
    height: 2px;
    background: linear-gradient(90deg, transparent, var(--md-primary) 50%, transparent)
        no-repeat -45% 0 / 42% 100%;
    animation: workspace-bootstrap-progress 1.8s ease-in-out infinite;
    pointer-events: none;
}
@keyframes workspace-bootstrap-progress {
    from { background-position-x: -80%; }
    to { background-position-x: 180%; }
}
@media (prefers-reduced-motion: reduce) {
    .workspace-bootstrap-status__body--active::after {
        animation: none;
        background: var(--md-primary);
    }
}
.workspace-bootstrap-status__body--determinate::after {
    inset-inline-end: auto;
    width: var(--workspace-bootstrap-progress, 0%);
    background: var(--md-primary);
    animation: none;
}
</style>
