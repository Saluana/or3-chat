<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useToast } from '#imports';
import { updateMemory } from '../home/widget-memory';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useWorkspaceChatHomeTheme } from '~/composables/chat/useWorkspaceChatHomeTheme';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import { widgetHtml, widgetPreview, widgetPrompt } from '~~/shared/workspace-chat-home/generated';
import { appendHomeBlock } from '~~/shared/workspace-chat-home/grid';
import { WorkspaceHomeLayoutSchema } from '~~/shared/workspace-chat-home/schema';
import type { WorkspaceHomeSettings } from '~~/shared/workspace-chat-home/settings';
import SaveHomeWidget from '../home/SaveHomeWidget.vue';
import { widgetUpload } from '../home/widget-library';
import GeneratedHomeWidget from '../home/GeneratedHomeWidget.vue';

const props = defineProps<{ card: ToolCardContext }>();
const toast = useToast();
// Undefined leaves storage untouched. An empty string explicitly clears it.
const city = ref<string>();
const session = useSessionContext({ autoLoad: false });
const { themeLayout } = useWorkspaceChatHomeTheme();
const preview = computed(() => props.card.status === 'complete' ? widgetPreview.safeParse(props.card.result).data : undefined);
const html = computed(() => widgetHtml.safeParse((props.card.args as { html?: unknown } | null)?.html).data);
const ready = ref(false);
const saving = ref(false);
const error = ref('');
const home = computed(() => session.data.value?.workspaceHome);
const owner = computed(() => {
    const current = session.data.value?.session;
    return current?.role === 'owner' && current.workspace?.id === preview.value?.workspaceId && home.value?.canEdit;
});
const weatherReadScope = computed(() => {
    const current = session.data.value?.session;
    if (!preview.value?.replace || !owner.value || !current?.user?.id) return;
    return JSON.stringify([current.user.id, preview.value.workspaceId, preview.value.block.id]);
});
watch([() => preview.value?.block.assetId, () => session.data.value?.session?.user?.id,
    () => session.data.value?.session?.workspace?.id], () => { city.value = undefined; }, { flush: 'sync' });
const published = computed(() => home.value?.layout?.rows.some(row => row.cells.some(cell =>
    cell.blocks.some(block => block.kind === 'generated' && block.assetId === preview.value?.block.assetId))));

async function publish(asCopy = false) {
    const snapshot = preview.value;
    const userId = session.data.value?.session?.user?.id;
    const source = html.value;
    if (!ready.value || !owner.value || !userId || !source || !snapshot || saving.value || (published.value && !asCopy)) return;
    const { workspaceId, revision } = snapshot;
    const replace = snapshot.replace && !asCopy;
    const block = asCopy ? { ...snapshot.block, id: crypto.randomUUID() } : snapshot.block;
    saving.value = true;
    error.value = '';
    try {
        const current = await $fetch<WorkspaceHomeSettings, '/api/workspaces/home'>('/api/workspaces/home', { query: { workspaceId } });
        if (!owner.value || session.data.value?.session?.user?.id !== userId || preview.value !== snapshot || source !== html.value) return;
        // Independent new previews can append to the latest layout. Replacements
        // still require their original revision so they cannot overwrite an edit.
        if (!current.canEdit || (replace && current.revision !== revision)) {
            error.value = 'The home changed. Ask for a fresh preview before publishing.';
            return;
        }
        const layout = WorkspaceHomeLayoutSchema.parse(current.layout ?? themeLayout.value);
        if (replace) {
            const cell = layout.rows.flatMap(row => row.cells).find(cell => cell.blocks.some(item => item.kind === 'generated' && item.id === block.id));
            if (!cell) throw new Error('Missing widget');
            cell.blocks = cell.blocks.map(item => item.id === block.id ? block : item);
        } else {
            appendHomeBlock(layout, block);
        }
        const checked = WorkspaceHomeLayoutSchema.safeParse(layout);
        if (!checked.success) {
            error.value = checked.error.issues[0]?.message ?? 'Make room on the start screen first.';
            return;
        }
        const data = widgetUpload(source);
        const result = await $fetch<WorkspaceHomeSettings, '/api/workspaces/home'>('/api/workspaces/home', {
            method: 'POST', headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: { workspaceId, revision: current.revision, layout: checked.data, uploads: [{ id: block.assetId, data }] },
        });
        session.applyWorkspaceHome({ userId, workspaceId }, result);
        if (session.data.value?.session?.user?.id !== userId || !owner.value) return;
        if (city.value !== undefined && (replace || city.value)) {
            const scope = JSON.stringify([userId, workspaceId, block.id]);
            await updateMemory(scope + ':weather', city.value ? { key: 'city', value: city.value } : null).catch(() => {
                toast.add({ title: 'Choose your city again on Home', color: 'warning' });
            });
        }
        toast.add({ title: 'Published to workspace home' });
    } catch {
        error.value = 'Could not publish. Check your connection and reload the start screen.';
    } finally { saving.value = false; }
}
</script>

<template>
    <GeneratedHomeWidget v-if="preview && html" class="my-4" :key="preview.block.assetId" :block="preview.block" :preview-workspace-id="preview.workspaceId" :html="html" :weather-read-scope="weatherReadScope" preview
        @ready="ready = $event" @city="city = $event">
        <template #tools>
            <UPopover v-if="owner">
                <UButton size="sm" color="neutral" variant="subtle" icon="i-lucide-pin"
                    :title="published ? 'On Home · Save or add another copy' : 'Save or pin widget'"
                    :aria-label="'Pin ' + preview.block.title" />
                <template #content>
                    <div class="flex max-w-72 flex-col gap-2 p-3 text-sm">
                        <SaveHomeWidget :block="preview.block" :html="html" />
                        <span class="border-t border-default pt-2">{{ published ? 'Already on Home.' : 'Everyone in this workspace will see the widget.' }}</span>
                        <details v-if="preview.block.tools" class="break-all text-xs">
                            <summary>Shared tools and arguments</summary>
                            <pre class="max-h-48 overflow-auto whitespace-pre-wrap">{{ JSON.stringify(preview.block.tools, null, 2) }}</pre>
                        </details>
                        <div v-if="preview.block.connector" class="break-all text-xs">
                            Shared connector arguments for {{ preview.block.connector.tool }}
                            <pre class="whitespace-pre-wrap">{{ JSON.stringify(preview.block.connector.args, null, 2) }}</pre>
                        </div>
                        <p v-if="preview.block.source" class="break-all text-xs">{{ preview.block.source.url }}</p>
                        <details v-if="preview.block.action">
                            <summary class="cursor-pointer">{{ preview.block.action.label }}</summary>
                            <p class="mt-1 whitespace-pre-wrap break-words text-xs">{{ widgetPrompt(preview.block) }}</p>
                        </details>
                        <UButton size="sm" class="self-end" :disabled="!ready" :loading="saving" @click="publish(!!published)">
                            {{ published ? 'Add another copy' : preview.replace ? 'Update home' : 'Add to home' }}
                        </UButton>
                        <UButton v-if="preview.replace && !published" size="sm" color="neutral" variant="ghost"
                            :disabled="!ready || saving" @click="publish(true)">Add as a new widget</UButton>
                        <p v-if="error" role="alert" class="text-sm">{{ error }}</p>
                    </div>
                </template>
            </UPopover>
        </template>
    </GeneratedHomeWidget>
    <p v-else role="status">{{ card.status === 'running' ? 'Designing widget…' : 'Widget preview unavailable.' }}</p>
</template>
