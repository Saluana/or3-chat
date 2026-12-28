<template>
    <div class="space-y-8">
        <AdminConfigEditor
            title="Features"
            description="Choose which tools are available to your users."
            :groups="['Features']"
            variant="features"
        />
        <section aria-labelledby="experimental-features" class="space-y-3">
            <h2 id="experimental-features" class="text-lg font-semibold">Experimental</h2>
            <div class="divide-y-[length:var(--md-border-width)] divide-(--md-outline-variant) rounded-(--md-border-radius) border-[length:var(--md-border-width)] border-(--md-outline-variant) bg-(--md-surface-container-low)">
                <AgentInstanceSetting @change="agents = $event" />
                <AgentRelaySetting v-if="agents" />
            </div>
        </section>
    </div>
</template>

<script setup lang="ts">
import AdminConfigEditor from '~/components/admin/system/AdminConfigEditor.vue';
import AgentRelaySetting from '~/components/admin/AgentRelaySetting.vue';
import AgentInstanceSetting from '~/components/agents/AgentInstanceSetting.vue';

const agents = ref(false);

definePageMeta({
    layout: 'admin',
    middleware: ['admin-auth'],
});
</script>
