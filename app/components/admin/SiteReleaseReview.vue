<script setup lang="ts">
import { computed } from 'vue';
import { TRUSTED_PLUGIN_GRANT_DESCRIPTIONS } from '~~/shared/plugins/grant-description';

const props = defineProps<{
    pluginId: string;
    version: string;
    digest: string;
    grants: string[];
    authority: {
        trust?: string;
        destinations?: { host: string }[];
        dataScopes?: string[];
        connectionScopes?: string[];
        writes?: string[];
    } | null;
}>();

const groups = computed(() => {
    const data: string[] = [];
    const tools: string[] = [];
    const layout: string[] = [];
    const remaining = new Set(props.grants);
    function combine(target: string[], keys: string[], label: string) {
        if (!keys.every(key => remaining.has(key))) return;
        keys.forEach(key => remaining.delete(key));
        target.push(label);
    }
    combine(data, ['posts.read', 'posts.write'], 'Read, create and edit workspace posts.');
    combine(data, ['storage.read', 'storage.write'], 'Read, save and delete this plugin’s data.');
    combine(tools, ['tools.register.client', 'tools.model.register'], 'Add tools that chat assistants and AI models can call.');
    combine(layout, ['ui.sidebar.register', 'ui.pane.register', 'ui.command-palette.register'], 'Add sidebar items, workspace panes and commands.');
    combine(layout, ['chat.message.renderer', 'chat.editor.extension'], 'Change how messages look and add features to the editor.');
    for (const key of remaining) {
        const group = /^(tools|hooks|jobs)\./.test(key) ? tools
            : /^(ui|activity)\./.test(key) ? layout : data;
        group.push(Object.hasOwn(TRUSTED_PLUGIN_GRANT_DESCRIPTIONS, key)
            ? TRUSTED_PLUGIN_GRANT_DESCRIPTIONS[key]!
            : `Unrecognized permission — ${key}`);
    }
    const a = props.authority;
    if (a?.destinations?.length) data.push('Connect to ' + a.destinations.map(d => d.host).join(', '));
    for (const [label, scopes] of [['Data access', a?.dataScopes], ['Connections', a?.connectionScopes], ['Changes', a?.writes]] as const) {
        const extra = scopes?.filter(scope => !props.grants.includes(scope));
        if (extra?.length) data.push(label + ' — ' + extra.join(', '));
    }
    return [
        { title: 'Data and access', items: data },
        { title: 'Tools and automation', items: tools },
        { title: 'Workspace layout', items: layout },
    ].filter(group => group.items.length);
});
</script>

<template>
    <div class="mt-4 space-y-4 text-sm text-(--ui-text) wrap-anywhere">
        <div v-if="authority?.trust === 'trusted-host'" class="rounded-lg border border-(--ui-border) bg-(--ui-bg-elevated) p-3">
            <strong>Runs directly in OR3</strong>
            <p>This plugin runs alongside the app without a sandbox. Only approve it if you trust the publisher.</p>
        </div>
        <p v-else-if="authority?.trust === 'isolated-client'">Runs in an isolated browser environment.</p>
        <p v-else>Review the technical details before approving. The level of isolation is unclear.</p>
        <section v-for="group in groups" :key="group.title">
            <h3 class="font-semibold text-(--ui-text-highlighted)">{{ group.title }}</h3>
            <ul class="mt-1 list-disc space-y-1 pl-5">
                <li v-for="(item, index) in group.items" :key="index">{{ item }}</li>
            </ul>
        </section>
        <p v-if="!groups.length">No additional permissions listed.</p>
        <details class="border-t border-(--ui-border) pt-3">
            <summary class="cursor-pointer font-medium">Technical details</summary>
            <div class="mt-2 space-y-2 text-xs">
                <p>{{ pluginId }} · {{ version }}</p>
                <p>Package hash <code class="break-all">{{ digest }}</code></p>
                <p>Permissions {{ grants.join(', ') || 'None' }}</p>
                <pre class="whitespace-pre-wrap break-all">{{ JSON.stringify(authority, null, 2) }}</pre>
            </div>
        </details>
    </div>
</template>
