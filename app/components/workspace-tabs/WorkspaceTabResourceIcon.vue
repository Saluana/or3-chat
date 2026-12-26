<template>
    <AppIcon :image="image" :icon="tabIcon(tab, icon)" />
</template>

<script setup lang="ts">
import AppIcon from '~/components/ui/AppIcon.vue';
import { useWorkspaceTabIcon } from '~/composables/core/useWorkspaceTabIcon';
import type { WorkspaceTab } from '~/core/workspace-tabs/types';

defineProps<{ tab: WorkspaceTab; icon?: string; image?: string }>();

// Resolve inside the leaf so theme changes don't trigger TransitionGroup layout.
const tabIcon = useWorkspaceTabIcon();
</script>
