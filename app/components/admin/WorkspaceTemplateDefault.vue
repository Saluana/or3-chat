<template>
    <section v-if="enabled || error" aria-labelledby="default-template-title"
        class="space-y-3 rounded-[var(--md-sys-shape-corner-medium,12px)] border border-[var(--md-outline-variant)] bg-[var(--md-surface)] p-4">
        <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="min-w-0">
                <h2 id="default-template-title" class="font-medium">Default workspace template</h2>
                <p v-if="enabled" class="break-words text-sm opacity-80" role="status">
                    <template v-if="current">
                        <a v-if="current.status === 'active'" class="underline" :href="publicOrigin + '/s/' + current.slug" target="_blank" rel="noopener">{{ current.title }}</a>
                        <span v-else>{{ current.title }}</span>
                        · /s/{{ current.slug }}
                    </template>
                    <template v-else>New workspaces use the standard site settings.</template>
                </p>
            </div>
            <div v-if="enabled && !editing" class="flex flex-wrap gap-2">
                <UButton v-if="current" variant="ghost" color="neutral" :disabled="busy" @click="save(null)">Clear default</UButton>
                <UButton variant="soft" color="neutral" :disabled="busy" @click="edit">
                    {{ current ? 'Change template' : 'Choose template' }}
                </UButton>
            </div>
        </div>
        <p v-if="current && current.status !== 'active'" class="text-sm text-[var(--md-error)]">
            {{ current.status === 'changed' ? 'This template has changed. Review it again to use the new version.' : 'This template is offline.' }}
            New workspaces use standard settings for now.
        </p>
        <form v-if="editing" class="space-y-3" @submit.prevent="review">
            <UFormField label="Published template link" description="Copy a link from Dashboard → Workspaces → Share as template on this site.">
                <div class="mt-1 flex flex-wrap gap-2">
                    <UInput v-model="link" aria-label="Published template link" placeholder="/s/my-template" class="min-w-0 grow"
                        :disabled="busy" @update:model-value="preview = null; error = ''" />
                    <UButton type="submit" variant="soft" :disabled="busy || !link.trim()">Review template</UButton>
                    <UButton type="button" variant="ghost" color="neutral" :disabled="busy" @click="cancel">Cancel</UButton>
                </div>
            </UFormField>
            <div v-if="preview" class="space-y-2 break-words text-sm">
                <a class="font-medium underline" :href="'/s/' + preview.slug" target="_blank" rel="noopener">{{ preview.title }}</a>
                <p>{{ preview.theme }} theme{{ preview.models ? ' · Includes model settings' : '' }}
                    <span v-if="preview.disabledTools"> · {{ preview.disabledTools }} {{ preview.disabledTools === 1 ? 'tool' : 'tools' }} disabled</span>
                </p>
                <details v-for="(prompt, index) in preview.prompts" :key="index">
                    <summary class="cursor-pointer">Prompt · {{ prompt.title }}</summary>
                    <p class="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-[var(--md-surface-container-low)] p-2">{{ prompt.text }}</p>
                </details>
                <p v-if="preview.plugins.length">Plugins · {{ preview.plugins.join(', ') }}</p>
                <p v-if="preview.connectors.length">Connectors · {{ preview.connectors.join(', ') }}</p>
                <p>This version applies to all new workspaces unless someone chooses a different template or restores a backup. Existing workspaces stay unchanged. Republishing pauses the default until you review it again.</p>
                <UButton type="button" :loading="busy" @click="save(preview)">Set as default</UButton>
            </div>
        </form>
        <div v-if="error" class="flex flex-wrap items-center gap-2">
            <p role="alert" class="text-sm text-[var(--md-error)]">{{ error }}</p>
            <UButton color="neutral" variant="soft" :disabled="busy" @click="load">Reload setting</UButton>
        </div>
    </section>
</template>

<script setup lang="ts">
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';

type Selection = { title: string; slug: string; revision: string };
type Current = Selection & { status: 'active' | 'changed' | 'unavailable' };
type Preview = Selection & { theme: string; models: boolean; disabledTools: number; prompts: { title: string; text: string }[]; plugins: string[]; connectors: string[] };
const endpoint = '/api/admin/workspace-template-default';
const enabled = ref(false);
const publicOrigin = ref('');
const current = ref<Current | null>(null);
const preview = ref<Preview | null>(null);
const link = ref('');
const editing = ref(false);
const busy = ref(false);
const error = ref('');
const { getMessage } = useApiError();

function cancel() {
    editing.value = false;
    preview.value = null;
    error.value = '';
}
function edit() {
    link.value = current.value ? '/s/' + current.value.slug : '';
    editing.value = true;
}
async function load() {
    cancel();
    busy.value = true;
    try {
        const result = await $fetch<{ enabled: boolean; current?: Current | null; publicOrigin?: string | null }, typeof endpoint>(endpoint);
        enabled.value = result.enabled;
        publicOrigin.value = result.publicOrigin ?? '';
        current.value = result.current ?? null;
    } catch (cause) {
        error.value = getMessage(cause, 'Could not load the default template.');
    } finally { busy.value = false; }
}
async function review() {
    if (busy.value) return;
    error.value = '';
    preview.value = null;
    busy.value = true;
    try {
        const input = link.value.trim();
        const url = new URL(/^[a-z0-9-]+$/.test(input) ? '/s/' + input : input, location.origin);
        const slug = /^\/s\/([a-z0-9-]+)\/?$/.exec(url.pathname)?.[1];
        if (!slug || url.username || url.password || (url.origin !== location.origin && url.origin !== publicOrigin.value)) {
            error.value = 'Enter a published template link from this site.';
            return;
        }
        const result = await $fetch<{ preview: Preview }, typeof endpoint>(endpoint, { query: { slug } });
        preview.value = result.preview;
    } catch {
        error.value = 'Could not open this template. Check that the link is published on this site.';
    } finally { busy.value = false; }
}
async function save(choice: Preview | null) {
    if (busy.value) return;
    busy.value = true;
    try {
        const next = choice && { slug: choice.slug, revision: choice.revision };
        const result = await $fetch<{ current: Current | null }, typeof endpoint>(endpoint, {
            method: 'POST', headers: ADMIN_HEADERS, body: { expected: current.value?.revision ?? null, next },
        });
        current.value = result.current;
        cancel();
    } catch (cause) {
        error.value = getMessage(cause, 'Could not save the default template. Reload the setting and try again.');
    } finally { busy.value = false; }
}
onMounted(load);
</script>
