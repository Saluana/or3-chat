<script setup lang="ts">
defineProps<{
    title: string;
    type: string;
    size: string;
    icon: string;
    coverage: string;
    project: string;
    filesLocation?: string;
    projectLocations?: { id: string; name: string; path: string }[];
    text: string;
    imageUrl: string;
    imagePending?: boolean;
    imageWidth?: number;
    imageHeight?: number;
    partial: boolean;
    disabled: boolean;
    document: boolean;
    status?: string;
}>();
defineEmits<{ ask: []; download: []; open: []; reveal: []; revealProject: [id: string] }>();
const chatIcon = useIcon('sidebar.chat');
const openIcon = useIcon('ui.open_tab');
const downloadIcon = useIcon('ui.download');
</script>

<template>
    <div class="file-preview">
        <div class="preview-summary">
            <span class="preview-icon"><UIcon :name="icon" class="size-6" /></span>
            <div>
                <h2>{{ title }}</h2>
                <p>{{ type }}<template v-if="size !== '—'"> · {{ size }}</template></p>
            </div>
        </div>
        <div class="preview-actions">
            <UButton size="workspace" label="Ask in chat" :icon="chatIcon" class="justify-center min-w-0 flex-1 gap-2" :disabled="disabled" @click="$emit('ask')" />
            <UButton size="workspace" :icon="downloadIcon" aria-label="Download" :title="document ? 'Download as Markdown' : 'Download original'" color="neutral" variant="outline" square :disabled="disabled" @click="$emit('download')" />
        </div>
        <UButton v-if="document" size="workspace" label="Open document" :icon="openIcon" color="neutral" variant="outline" class="w-full justify-center gap-2" @click="$emit('open')" />
        <div class="preview-content" :aria-busy="imagePending">
            <div v-if="imagePending || imageUrl" class="preview-image">
                <img v-if="imageUrl" :src="imageUrl" :alt="title" :width="imageWidth" :height="imageHeight" />
                <span v-else role="status">Loading image…</span>
            </div>
            <p v-if="!document && !imagePending && !imageUrl && partial" class="preview-note">{{ text ? 'Showing the searchable portion of this file.' : 'A preview is not available for this format. Download the original to open it.' }}</p>
            <pre v-if="text">{{ text }}</pre>
            <p v-else-if="document" class="preview-note">This document is empty.</p>
        </div>
        <div class="preview-information">
            <h3>File details</h3>
            <dl>
                <div><dt>Type</dt><dd>{{ type }}</dd></div>
                <div v-if="size !== '—'"><dt>Size</dt><dd>{{ size }}</dd></div>
                <div v-if="filesLocation"><dt>Files location</dt><dd>{{ filesLocation }}</dd></div>
                <template v-if="projectLocations">
                    <div v-for="location in projectLocations" :key="location.id">
                        <dt>Project {{ location.name }} location</dt>
                        <dd>{{ location.path }}</dd>
                    </div>
                </template>
                <div v-else><dt>Project</dt><dd>{{ project || 'No project' }}</dd></div>
                <div><dt>Search</dt><dd>{{ coverage }}</dd></div>
                <div v-if="status"><dt>Storage</dt><dd>{{ status }}</dd></div>
            </dl>
            <UButton v-if="filesLocation" label="Show in Files" size="workspace" color="neutral" variant="ghost"
                class="mt-3" @click="$emit('reveal')" />
            <UButton v-for="location in disabled ? [] : projectLocations ?? []" :key="location.id"
                :label="'Show in project ' + location.name" size="workspace" color="neutral" variant="ghost"
                class="mt-3 max-w-full" :ui="{ label: 'truncate' }" @click="$emit('revealProject', location.id)" />
        </div>
    </div>
</template>

<style scoped>
.file-preview { min-width: 0; max-width: 640px; margin-inline: auto; color: var(--md-on-surface); }
.preview-summary { display: flex; align-items: center; gap: 12px; }
.preview-icon {
    display: grid;
    place-items: center;
    flex: none;
    width: 44px;
    height: 44px;
    color: var(--md-primary);
    background: color-mix(in srgb, var(--md-primary) 10%, var(--md-surface));
    border-radius: var(--md-border-radius-small);
}
.preview-summary h2 { font-size: 16px; font-weight: 600; overflow-wrap: anywhere; line-height: 1.35; }
.preview-summary p { font-size: 13px; color: var(--md-on-surface-variant); margin-top: 3px; }
.preview-actions { display: flex; gap: 10px; margin: 18px 0 10px; }
.preview-content { margin-top: 18px; font-size: 14px; line-height: 1.6; }
.preview-image, .preview-content pre {
    background: var(--md-surface-container-low,var(--md-surface-variant));
    border-radius: var(--md-border-radius-small);
}
/* The preview slot stays the same size while metadata and pixels arrive. */
.preview-image {
    height: min(40svh, 400px);
    display: grid;
    place-items: center;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    overflow: hidden;
    color: var(--md-on-surface-variant);
}
.preview-image img { width: 100%; height: 100%; object-fit: contain; }
.preview-content pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: 14px; }
.preview-note { color: var(--md-on-surface-variant); margin-bottom: 12px; }
.preview-information { margin-top: 20px; padding-top: 18px; border-top: 1px solid var(--md-border-color,var(--md-outline-variant)); }
.preview-information h3 { font-weight: 600; font-size: 14px; margin-bottom: 14px; }
.preview-information dl { display: grid; gap: 12px; font-size: 13px; overflow-wrap: anywhere; }
.preview-information dl > div { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: 12px; }
.preview-information dt { color: var(--md-on-surface-variant); }
.preview-information dd { text-align: end; }
</style>
