<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { AgentCommand } from '~~/packages/agent-connector/src/contracts';
import './agent-rows.css';

const props = defineProps<{ text: string; commands: AgentCommand[]; focused: boolean; agent: string }>();
const emit = defineEmits<{ choose: [text: string] }>();
const dismissed = ref(false);
const index = ref(0);
const list = ref<HTMLElement>();
const matches = computed(() => {
    if (!props.focused || dismissed.value || !/^\/[^\s/]*$/.test(props.text)) return [];
    const query = props.text.slice(1).toLowerCase();
    if (!query) return props.commands;
    const prefix: AgentCommand[] = [];
    const other: AgentCommand[] = [];
    for (const command of props.commands) {
        const name = command.name.toLowerCase();
        if (name.startsWith(query)) prefix.push(command);
        else if (name.includes(query) || command.description.toLowerCase().includes(query)) other.push(command);
    }
    return prefix.concat(other);
});
watch(() => props.text, () => { dismissed.value = false; });
watch(matches, () => {
    index.value = 0;
    if (list.value) list.value.scrollTop = 0;
});

function choose(command: AgentCommand) {
    // Completion inserts a draft. It never executes a command on selection.
    emit('choose', '/' + command.name + ' ');
}
function keydown(event: KeyboardEvent) {
    const entries = matches.value;
    if (!entries.length || event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const current = entries[index.value];
    if (!current) return;
    if (event.key === 'Enter' && props.text === '/' + current.name) return;
    if (!['Escape', 'ArrowDown', 'ArrowUp', 'Tab', 'Enter'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') dismissed.value = true;
    else if (event.key === 'Tab' || event.key === 'Enter') choose(current);
    else {
        index.value = (index.value + (event.key === 'ArrowUp' ? -1 : 1) + entries.length) % entries.length;
        void nextTick(() => list.value?.children[index.value]?.scrollIntoView({ block: 'nearest' }));
    }
}
defineExpose({ keydown });
</script>

<template>
    <div v-if="matches.length" class="agent-commands agent-menu absolute inset-x-0 bottom-full z-30 mb-2 cursor-default"
        @mousedown.prevent @click.stop>
        <div ref="list" role="listbox" :aria-label="`${agent} commands`" class="max-h-[min(18rem,35dvh)] overflow-y-auto overscroll-contain">
            <button v-for="(item, i) in matches" :key="item.name" type="button" role="option" tabindex="-1"
                :aria-selected="i === index" class="agent-menu__row" @click="choose(item)">
                <span class="min-w-0 grow">
                    <span class="flex items-baseline gap-2">
                        <span class="wrap-anywhere font-medium">/{{ item.name }}</span>
                        <span v-if="item.hint" class="agent-menu__note truncate">{{ item.hint }}</span>
                    </span>
                    <span class="agent-menu__note line-clamp-2 wrap-anywhere" :title="item.description">{{ item.description }}</span>
                </span>
            </button>
        </div>
        <span role="status" class="sr-only">{{ matches[index]?.name }}, {{ index + 1 }} of {{ matches.length }}. {{ matches[index]?.description }}</span>
    </div>
</template>

<style scoped>
.agent-commands {
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius-large);
    background: var(--md-surface);
    box-shadow: var(--app-elevation-medium, none);
}
</style>
