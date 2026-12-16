<script setup lang="ts">
import SidebarPluginLibrary from '../sidebar/SidebarPluginLibrary.vue';
import { pluginLibraryAvailable } from '~/composables/sidebar/useActiveSidebarPage';
</script>

<template>
    <div class="flex min-h-0 flex-col mx-auto w-full max-w-3xl px-3 pt-2">
        <SidebarPluginLibrary v-if="pluginLibraryAvailable" in-pane />
        <p v-else role="status">Plugins are unavailable in this workspace.</p>
    </div>
</template>
