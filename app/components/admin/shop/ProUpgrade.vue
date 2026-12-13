<template>
    <section aria-label="Chat upgrade check" class="space-y-2 text-sm wrap-anywhere">
        <form class="flex flex-wrap items-end gap-2" @submit.prevent="check(target)">
            <label class="flex min-w-0 flex-col gap-1">
                <span>Target Chat version</span>
                <UInput
                    v-model="target"
                    aria-label="Target Chat version"
                    maxlength="64"
                    autocomplete="off"
                    :placeholder="current"
                    @update:model-value="reset"
                />
            </label>
            <UButton type="submit" color="neutral" variant="soft" :loading="pending"
                >Check upgrade</UButton
            >
        </form>
        <p>
            Running Chat {{ current }}. Before upgrading, back up Chat, packages, settings and site data.
            To roll back, pause writes and restore the last safe versions with their matching snapshot.
        </p>
        <p role="status">
            {{
                pending
                    ? 'Checking installed versions…'
                    : problem ||
                      (checked
                          ? 'Installed Pro versions for Chat ' + checked + ' · ' + installed.length
                          : '')
            }}
        </p>
        <ul v-if="checked" class="space-y-2">
            <li v-for="row in installed" :key="row.pluginId" :data-pro-installed="row.releaseId">
                <strong>{{ row.pluginId }} · {{ row.version }}</strong>
                <ProReport :report="find(row)" :chat-version="checked" :supported="supported" />
            </li>
        </ul>
        <UButton
            v-if="cursor"
            color="neutral"
            variant="outline"
            :disabled="pending"
            @click="check(checked, cursor)"
            >Check more reports</UButton
        >
    </section>
</template>
<script setup lang="ts">
import { ref } from 'vue';
import type { ProLink } from '~~/shared/pro/connection';
import { useProCompatibility } from '~/composables/admin/useProCompatibility';
import ProReport from './ProReport.vue';

const props = defineProps<{
    link: ProLink;
    includedBefore: string;
    revision: string;
    current: string;
}>();
const target = ref(props.current);
const { installed, checked, cursor, pending, problem, supported, check, find, reset } =
    useProCompatibility(props, () => props.revision);
</script>
