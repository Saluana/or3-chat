<template>
    <div
        v-bind="containerProps"
        :class="['tool-call-indicator my-3', containerProps?.class ?? '']"
    >
        <component
            :is="isExpandable ? 'details' : 'div'"
            v-bind="isExpandable ? detailsProps : undefined"
            :data-expandable="isExpandable ? 'true' : 'false'"
            :class="[
                'or3-details tool-call-indicator-details text-sm text-[var(--md-on-surface-variant)]',
                detailsProps?.class ?? '',
            ]"
            :open="activity?.expanded || undefined"
            @toggle="onToggle"
        >
            <component
                :is="isExpandable ? 'summary' : 'div'"
                v-bind="isExpandable ? summaryProps : undefined"
                :class="[
                    'tool-call-indicator-summary inline-flex max-w-full items-center gap-2 py-1 select-none',
                    isExpandable
                        ? 'cursor-pointer hover:text-[var(--md-on-surface)]'
                        : 'cursor-default',
                    summaryProps?.class ?? '',
                ]"
            >
                <UIcon
                    v-if="(activity?.running ?? isRunning) && !waitingOtherDevice"
                    :name="loaderIcon"
                    class="size-4 shrink-0 animate-spin"
                />
                <UIcon
                    v-else
                    :name="activity?.icon ?? groupIcon"
                    class="size-4 shrink-0"
                />
                <span class="min-w-0 truncate leading-5" :title="activity?.label ?? groupLabel">{{ activity?.label ?? groupLabel }}</span>
                <UIcon
                    v-if="isExpandable"
                    name="i-lucide-chevron-down"
                    class="tool-call-chevron size-4 shrink-0 transition-transform duration-200"
                />
            </component>

            <div
                v-if="isExpandable"
                class="tool-call-expanded-content ml-2 mt-1 min-w-0 space-y-3 border-l-[length:var(--md-border-width-subtle,var(--md-border-width))] border-[var(--md-outline-variant)] py-1 pl-5"
            >
                <slot v-if="activity" />
                <template v-else>
                <component
                    :is="toolCalls.length > 1 ? 'details' : 'div'"
                    v-for="(call, index) in detailedCalls"
                    :key="call.id || `tool-detail-${index}`"
                    class="or3-details tool-call-detail min-w-0 text-xs"
                    @toggle="onToggle"
                >
                    <summary v-if="toolCalls.length > 1" class="flex min-w-0 cursor-pointer items-center gap-2">
                        <UIcon
                            :name="iconForCall(call)"
                            class="size-3.5 shrink-0 text-[var(--md-on-surface-variant)]"
                        />
                        <span
                            class="min-w-0 font-medium leading-5 text-[var(--md-on-surface)]"
                        >
                            {{ toolLabel(call) }}
                        </span>
                    </summary>
                    <p v-if="isWaitingOtherDevice(call)" class="mb-1">
                        This browser tool can only run on the device that started this chat.
                    </p>
                    <pre
                        v-if="call.status === 'error' && call.error"
                        class="tool-call-detail-value mt-1 max-h-56 max-w-full overflow-auto whitespace-pre-wrap break-words font-sans text-xs leading-5 text-[var(--md-error)]"
                        >{{ call.error }}</pre
                    >
                    <code v-if="call.name !== toolLabel(call)" class="break-all text-xs opacity-60">{{ call.name }}</code>
                    <pre
                        v-if="hasArguments(call)"
                        class="tool-call-detail-value ml-5 mt-1 max-h-56 max-w-full overflow-auto whitespace-pre-wrap break-all rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-[var(--md-surface-container-low)] px-2.5 py-2 font-mono text-[11px] leading-5 text-[var(--md-on-surface)]"
                        >{{ formatArgs(call.args) }}</pre
                    >
                    <pre
                        v-if="inlineResult(call)"
                        class="tool-call-detail-value ml-5 mt-1 max-h-56 max-w-full overflow-auto whitespace-pre-wrap break-all font-sans text-xs leading-5 text-[var(--md-on-surface-variant)]"
                        >{{ call.result }}</pre
                    >
                </component>
                </template>
            </div>
        </component>
        <div v-if="sources.length" class="mt-1 flex max-w-full flex-wrap items-center gap-2">
            <UButton
                v-for="receipt in visibleSources"
                :key="`${receipt.workspaceId}:${receipt.source.kind}:${receipt.source.id}`"
                v-bind="sourceButtonProps"
                v-theme="{ identifier: 'message.workspace-source', context: 'message' }"
                type="button"
                :aria-label="`Open source: ${receipt.source.title}`"
                class="workspace-source-button max-w-full"
                @click="openSource(receipt)"
            ><span class="min-w-0 whitespace-normal break-words">{{ receipt.action === 'created' ? 'Open document · ' : '' }}{{ receipt.source.title }}</span></UButton>
            <UButton
                v-if="sources.length > 3"
                v-bind="sourcesToggleProps"
                v-theme="{ identifier: 'message.workspace-sources-toggle', context: 'message' }"
                type="button"
                :aria-expanded="showAllSources"
                class="workspace-source-button"
                @click="showAllSources = !showAllSources"
            >
                {{ showAllSources ? 'Show fewer' : `Show all (${sources.length})` }}
            </UButton>
        </div>
        <p v-if="sourceError || hasPartialSources" role="status" class="mt-1 text-xs text-[var(--md-on-surface-variant)]">
            {{ sourceError || 'Partial source coverage · Read the next page for more.' }}
        </p>
        <WorkspaceDocumentChangeCard v-for="receipt in documentChanges" :key="receipt.changeId" :receipt="receipt" @resize="emit('resize')" />
    </div>
</template>

<script setup lang="ts">
import { presentError } from '~~/shared/errors';
import { computed, defineAsyncComponent, ref } from 'vue';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useButtonOverrides } from '~/composables/useTypedThemeOverrides';
import { useToolRegistryRead } from '~/utils/chat/tool-registry-store';
import { useIcon } from '~/composables/useIcon';
import { useWorkspaceToolReceipts } from '~/composables/chat/useWorkspaceToolReceipts';
import type { WorkspaceSourceReceipt } from '~/utils/chat/workspace-source-receipts';

interface ToolCall {
    id?: string;
    name: string;
    label?: string;
    status: 'loading' | 'complete' | 'error' | 'pending';
    waitingOtherDevice?: boolean;
    args?: string;
    result?: string;
    error?: string;
    runtime?: 'client' | 'server' | 'hybrid';
}

type ToolKind = 'edit' | 'read' | 'command' | 'search' | 'tests' | 'other';

const props = defineProps<{
    toolCalls: ToolCall[];
    activity?: { label: string; icon: string; expanded: boolean; running: boolean };
}>();
const emit = defineEmits<{
    resize: [];
}>();

const toolRegistry = useToolRegistryRead();
function toolLabel(call: ToolCall): string {
    if (call.name === 'search_models' && props.toolCalls.length > 1 && call.args) {
        try {
            const query = JSON.parse(call.args)?.query;
            if (typeof query === 'string' && query.trim()) return query.trim().slice(0, 80);
        } catch { /* Arguments may still be streaming. */ }
    }
    return call.label || toolRegistry.getTool(call.name)?.definition.ui?.label
        || call.name.replace(/[_-]+/g, ' ').replace(/^./, character => character.toUpperCase());
}
const loaderIcon = useIcon('chat.tool.loader');
const searchIcon = useIcon('ui.search');

const sourceButtonProps = useButtonOverrides(
    { component: 'button', context: 'message', identifier: 'message.workspace-source' },
    { variant: 'outline', color: 'neutral', size: 'md', class: 'h-9 min-h-9 px-3 py-1.5 text-[17px] leading-5 gap-2 max-md:h-11 max-md:min-h-11' }
);
const sourcesToggleProps = useButtonOverrides(
    { component: 'button', context: 'message', identifier: 'message.workspace-sources-toggle' },
    { variant: 'ghost', color: 'neutral', size: 'md', class: 'h-9 min-h-9 px-3 py-1.5 text-[17px] leading-5 gap-2 max-md:h-11 max-md:min-h-11' }
);
const showAllSources = ref(false);
const WorkspaceDocumentChangeCard = defineAsyncComponent(() => import('./WorkspaceDocumentChangeCard.vue'));
const receipts = useWorkspaceToolReceipts(() => props.toolCalls);
const documentChanges = computed(() => receipts.value.flatMap(receipt => receipt.documentChange ? [receipt.documentChange] : []));
const sourceError = ref('');
const sources = computed(() => {
    const unique = new Map<string, WorkspaceSourceReceipt>();
    for (const entry of receipts.value) for (const receipt of entry.sources) {
        unique.set(`${receipt.workspaceId}:${receipt.source.kind}:${receipt.source.id}`, receipt);
    }
    return [...unique.values()];
});
const visibleSources = computed(() => showAllSources.value ? sources.value : sources.value.slice(0, 3));
const hasPartialSources = computed(() => sources.value.some((receipt) => receipt.partial));
async function openSource(receipt: WorkspaceSourceReceipt) {
    sourceError.value = '';
    try {
        const { openWorkspaceSource } = await import('~/utils/chat/workspace-source-receipts');
        await openWorkspaceSource(receipt);
    } catch (error) {
        sourceError.value = presentError(error, { fallbackMessage: 'This source is unavailable.' }).message;
    }
}

function isWaitingOtherDevice(call: ToolCall): boolean {
    return call.waitingOtherDevice === true &&
        (call.status === 'pending' || call.status === 'loading');
}

function hasArguments(call: ToolCall): call is ToolCall & { args: string } {
    const args = call.args?.trim();
    return !!args && args !== '{}';
}

function inlineResult(call: ToolCall): boolean {
    return call.status === 'complete' && !!call.result?.trim() &&
        !call.result.startsWith('or3-tool-result:v1/');
}

function hasDetails(call: ToolCall): boolean {
    return Boolean(
        isWaitingOtherDevice(call) ||
        hasArguments(call) ||
        inlineResult(call) ||
        (call.status === 'error' && call.error?.trim())
    );
}

function toolKind(call: ToolCall): ToolKind {
    if (call.name === 'workspace_search') return 'search';
    if (call.name === 'workspace_read') return 'read';
    const hint = `${call.name} ${call.label ?? ''}`
        .toLowerCase()
        .replace(/[_.-]+/g, ' ');
    if (/\b(?:apply patch|file changes?|(?:edit\w*|writ\w*|patch\w*|creat\w*|delet\w*) files?)\b/.test(hint))
        return 'edit';
    if (/\b(?:read\w*|open\w*|inspect\w*) files?\b/.test(hint)) return 'read';
    if (/\b(?:command|shell|terminal|exec|bash)\b/.test(hint)) return 'command';
    if (/\b(?:search\w*|find\w*) (?:the )?(?:workspace|codebase|files?)\b|\b(?:grep|glob)\b/.test(hint))
        return 'search';
    if (/\b(?:run tests?|running tests?|ran tests?|vitest|jest|pytest|xcodebuild)\b/.test(hint))
        return 'tests';
    return 'other';
}

const detailedCalls = computed(() => props.toolCalls.filter(hasDetails));
const isExpandable = computed(() => !!props.activity || detailedCalls.value.length > 0);
const waitingOtherDevice = computed(() => props.toolCalls.find(isWaitingOtherDevice));
const isRunning = computed(() =>
    props.toolCalls.some(
        (call) => call.status === 'loading' || call.status === 'pending'
    )
);
const kinds = computed(() => {
    const groups = new Map<ToolKind, ToolCall[]>();
    for (const call of props.toolCalls) {
        if (call.status === 'error') continue;
        const kind = toolKind(call);
        groups.set(kind, [...(groups.get(kind) ?? []), call]);
    }
    return groups;
});
const groupLabel = computed(() => {
    if (waitingOtherDevice.value)
        return `Waiting for originating device · ${toolLabel(waitingOtherDevice.value)}`;
    const waitingForBrowser = props.toolCalls.filter(
        (call) => call.runtime === 'client' && call.status === 'pending'
    );
    if (waitingForBrowser.length > 0) {
        const names = waitingForBrowser
            .map((call) => toolLabel(call))
            .filter((label, index, all) => all.indexOf(label) === index);
        return `Waiting for this browser · ${names.join(', ')}`;
    }
    if (props.toolCalls.length > 1 && props.toolCalls.every(call => call.name === 'search_models' && call.status !== 'error'))
        return isRunning.value ? 'Finding models' : 'Find models';
    const labels: string[] = [];
    const failures = new Map<string, number>();
    for (const call of props.toolCalls) {
        if (call.status !== 'error') continue;
        const label = toolLabel(call);
        failures.set(label, (failures.get(label) ?? 0) + 1);
    }
    for (const [label, total] of failures) labels.push(total > 1 ? `${label} failed ${total} times` : `${label} failed`);
    const running = isRunning.value;
    const count = (kind: ToolKind) => kinds.value.get(kind)?.length ?? 0;
    if (count('edit'))
        labels.push(running ? 'Editing files' : 'Edited files');
    if (count('read')) {
        const total = count('read');
        const workspace = kinds.value.get('read')?.every((call) => call.name === 'workspace_read');
        labels.push(workspace
            ? total > 1 ? `${running ? 'Reading' : 'Read'} ${total} workspace sources`
                : running ? 'Reading workspace sources' : 'Read workspace sources'
            : total > 1 ? `${running ? 'Reading' : 'Read'} ${total} files`
                : running ? 'Reading files' : 'Read files');
    }
    if (count('command')) {
        const total = count('command');
        labels.push(
            running
                ? total === 1
                    ? 'Running a command'
                    : `Running ${total} commands`
                : total === 1
                  ? 'Ran a command'
                  : `Ran ${total} commands`
        );
    }
    if (count('search')) {
        const total = count('search');
        labels.push(
            `${running ? 'Searching the workspace' : 'Searched the workspace'}${total > 1 ? ` ${total} times` : ''}`
        );
    }
    if (count('tests')) labels.push(running ? 'Running tests' : 'Ran tests');
    const other = kinds.value.get('other') ?? [];
    labels.push(
        ...other
            .map((call) => call.name === 'workspace_create_document' ? running ? 'Creating document' : 'Created document'
                : call.name === 'workspace_update_project' ? running ? 'Updating project' : 'Updated project'
                : call.name === 'workspace_propose_document_edit' ? running ? 'Preparing document changes' : 'Document changes ready for review'
                : toolLabel(call))
            .filter((label, index, all) => all.indexOf(label) === index)
    );
    return labels.join(', ') || (running ? 'Working' : 'Completed activity');
});
const groupIcon = computed(() => {
    if (waitingOtherDevice.value) return 'i-lucide-history';
    if (props.toolCalls.some(call => call.status === 'error')) return 'i-lucide-circle-alert';
    if (kinds.value.size !== 1) return 'i-lucide-pencil';
    if (kinds.value.has('edit')) return 'i-lucide-pencil';
    if (kinds.value.has('read')) return 'i-lucide-file-search';
    if (kinds.value.has('command')) return 'i-lucide-square-terminal';
    if (kinds.value.has('search')) return searchIcon.value;
    if (kinds.value.has('tests')) return 'i-lucide-badge-check';
    return 'i-lucide-activity';
});

const containerProps = useThemeOverrides({
    component: 'div',
    context: 'message',
    identifier: 'message.tool-call-indicator',
    isNuxtUI: false,
});

const detailsProps = useThemeOverrides({
    component: 'details',
    context: 'message',
    identifier: 'message.tool-call-details',
    isNuxtUI: false,
});

const summaryProps = useThemeOverrides({
    component: 'summary',
    context: 'message',
    identifier: 'message.tool-call-summary',
    isNuxtUI: false,
});

function formatArgs(args: string): string {
    try {
        const parsed = JSON.parse(args);
        return JSON.stringify(parsed, null, 2);
    } catch {
        return args;
    }
}

function iconForCall(call: ToolCall): string {
    if (call.status === 'error') return 'i-lucide-circle-alert';
    const kind = toolKind(call);
    if (kind === 'edit') return 'i-lucide-pencil';
    if (kind === 'read') return 'i-lucide-file-search';
    if (kind === 'command') return 'i-lucide-square-terminal';
    if (kind === 'search') return searchIcon.value;
    if (kind === 'tests') return 'i-lucide-badge-check';
    return 'i-lucide-activity';
}

function onToggle() {
    emit('resize');
}
</script>

<style scoped>
.workspace-source-button {
    height: auto !important;
    transition-duration: var(--app-motion-duration-fast, 150ms);
    transition-timing-function: var(--app-motion-easing-standard, ease);
}

.workspace-source-button:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary)) !important;
    outline-offset: var(--app-focus-ring-offset, 2px);
}

@media (max-width: 767px), (pointer: coarse) {
    .workspace-source-button {
        min-height: 44px !important;
    }
}

@media (prefers-reduced-motion: reduce) {
    .workspace-source-button {
        transition: none;
    }
}

.tool-call-indicator summary {
    list-style: none;
}

.tool-call-indicator summary::-webkit-details-marker {
    display: none;
}

.tool-call-indicator details[open] .tool-call-chevron {
    transform: rotate(180deg);
}

.tool-call-detail-value {
    scrollbar-width: thin;
}
</style>
