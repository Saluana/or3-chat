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
            <AgentInstanceSetting />
        </section>
    </div>
</template>

<script setup lang="ts">
import AdminConfigEditor from '~/components/admin/system/AdminConfigEditor.vue';
import AgentInstanceSetting from '~/components/agents/AgentInstanceSetting.vue';

definePageMeta({
    layout: 'admin',
    middleware: ['admin-auth'],
});
</script>
