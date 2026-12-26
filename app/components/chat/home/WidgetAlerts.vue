<script setup lang="ts">
import { computed, ref } from 'vue';
import { useNotifications } from '~/composables/notifications/useNotifications';
import { useEventListener } from '@vueuse/core';
import type { WorkspaceHomeLayout } from '~~/shared/workspace-chat-home/schema';
import { alertsEnabled, selectedOption, widgetStorage } from './widget-alert-state';
import HomeSource from './HomeSource.vue';

const props = defineProps<{ layout: WorkspaceHomeLayout; user: string; workspace: string }>();
const { push } = useNotifications();
const revision = ref(0);
function update() { revision.value++; }
useEventListener('storage', update);
useEventListener(window, 'or3-widget-options', update);
const subscriptions = computed(() => {
    void revision.value;
    return props.layout.rows.flatMap(row => row.cells.flatMap(cell => cell.blocks.flatMap(block => {
        if (block.kind !== 'generated' || !block.source?.alert) return [];
        const key = widgetStorage(props.user, props.workspace, block.id);
        const option = selectedOption(key, block.source);
        const rule = block.source.alert;
        const body = rule.when === 'change' ? rule.path + ' changed.' : rule.path + ' went ' + rule.when + ' ' + rule.value + '.';
        return alertsEnabled(key, block.source, option)
            ? [{ key, body, id: block.id, title: block.title, source: block.source }] : [];
    })));
});
</script>
<template>
    <HomeSource v-for="item of subscriptions" :key="item.key" :id="item.id" :source="item.source"
        :workspace-id="workspace" :user-id="user" :preview="false" :visible="false" background
        @alert="push({ type: 'widget', title: item.title, body: item.body })" />
</template>
