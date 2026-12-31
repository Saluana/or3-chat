<!-- Legacy import used by trusted source plugins, including Tasks 0.1.0. -->
<template>
    <header class="pane-chrome-clearance-header" :style="headerStyle">
        <slot />
    </header>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { getGlobalMultiPaneApi } from '~/utils/multiPaneApi';

const multiPaneApi = getGlobalMultiPaneApi();

const hasMultiplePanes = computed(() => {
    if (!multiPaneApi) return false;
    return multiPaneApi.panes.value.length > 1;
});

const headerStyle = computed(() => ({
    '--or3-pane-header-right-extra-clearance': hasMultiplePanes.value ? '2.25rem' : '0px',
}));
</script>

<style scoped>
.pane-chrome-clearance-header {
    height: 48px;
    min-height: 48px;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding-left: calc(0.75rem + var(--or3-pane-chrome-left-clearance, 0px));
    padding-right: calc(
        0.75rem + var(--or3-pane-chrome-right-clearance, 0px) +
            var(--or3-pane-header-right-extra-clearance, 0px)
    );
    box-sizing: border-box;
}
</style>
