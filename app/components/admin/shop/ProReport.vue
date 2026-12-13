<template>
    <div class="space-y-1 text-sm wrap-anywhere">
        <p v-if="!report">
            Chat {{ chatVersion }} · No matching report. Pause the upgrade and check on staging.
        </p>
        <details v-else>
            <summary class="cursor-pointer py-1 font-medium" :class="{ 'text-warning': warning }">
                Chat {{ chatVersion }} · {{ outcome }}
                <template v-if="report.testedAt">
                    · {{ new Date(report.testedAt).toLocaleDateString() }}</template
                >
                <template v-if="report.requiredChanges.length"> · Changes required</template>
                <template v-if="report.permissionsAdded.length || report.permissionsRemoved.length">
                    · Permissions changed</template
                >
            </summary>
            <div class="space-y-1 py-1">
                <p v-if="report.configuration">Test setup · {{ report.configuration }}</p>
                <p v-for="change in report.requiredChanges" :key="change">Required · {{ change }}</p>
                <p v-if="report.permissionsAdded.length">
                    New permissions · {{ report.permissionsAdded.join(', ') }}
                </p>
                <p v-if="report.permissionsRemoved.length">
                    Removed permissions · {{ report.permissionsRemoved.join(', ') }}
                </p>
                <p v-if="report.safety === 'ok' && report.details && supported">
                    {{ report.details }}
                </p>
                <p><strong>Back up</strong> · {{ report.backup }}</p>
                <p><strong>Roll back</strong> · {{ report.rollback }}</p>
                <p class="font-mono text-xs">{{ report.releaseId }} · {{ report.envelopeDigest }}</p>
            </div>
        </details>
        <p v-if="warning">
            Pause the upgrade.
            {{
                report?.safety === 'ok'
                    ? 'Test this version on staging first.'
                    : 'Check advisories and choose a safe version.'
            }}
        </p>
    </div>
</template>
<script setup lang="ts">
import { computed } from 'vue';
import type { ProCompatibilityItem } from '~~/shared/pro/compatibility';
const props = defineProps<{
    report?: ProCompatibilityItem;
    chatVersion: string;
    supported: boolean;
}>();
const warning = computed(
    () => props.report && (props.report.safety !== 'ok' || props.report.outcome !== 'passed')
);
const outcome = computed(() => {
    const row = props.report;
    if (row?.safety === 'safety') return 'Safety hold';
    if (row?.safety === 'verification') return 'Verification failed';
    return row?.outcome === 'passed'
        ? 'Test passed'
        : row?.outcome === 'failed'
          ? 'Test failed'
          : 'Untested';
});
</script>
