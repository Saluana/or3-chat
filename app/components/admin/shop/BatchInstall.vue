<script setup lang="ts">
import { computed, onMounted, ref, shallowReactive } from 'vue';
import type { AdminShopReview } from '~~/server/api/admin/shop/marketplace/[pluginId].get';
import type { AdminShopPlugin } from '~~/server/api/admin/shop/offers/index.get';
import { readShopReview, useAddToShop } from '~/composables/admin/useAddToShop';
import { rememberPilot, reviewIssue } from '~/utils/admin/shop-install';
import { dependencyWarnings } from '~/utils/admin/shop-offers';
import ShopPermissions from '~/components/shop/ShopPermissions.vue';

const props = defineProps<{ selection: string[]; workspaceId: string; workspaceName?: string; plugins: readonly AdminShopPlugin[] }>();
const emit = defineEmits<{ busy: [boolean]; workspace: []; back: []; done: [] }>();
const rows = props.selection.map(id => shallowReactive({
    id, installer: useAddToShop(), review: null as AdminShopReview | null,
    error: '', report: '', state: 'checking' as 'checking' | 'blocked' | 'ready' | 'queued' | 'running' | 'failed' | 'saved',
}));
const remember = defineModel<boolean>('remember', { required: true });
const plan = ref(false);
const submitted = ref(false);
const busy = ref(false);
const needsPilot = computed(() => rows.some(row => row.review && !row.review.workspaceId && !row.review.installed));
const canCharge = computed(() => rows.every(({ review }) => review?.planAvailable &&
    review.license.rule === 'allowed' && (review.license.alternatives?.length ?? 0) < 2));
const targets = computed(() => rows.filter(row => row.state === (submitted.value ? 'failed' : 'ready')));
const loading = computed(() => rows.some(row => row.state === 'checking'));

// Never share an operation id, cancellation state or approval between plugins.
async function parallel<T>(items: T[], run: (item: T) => Promise<void>) {
    let index = 0;
    async function worker() {
        while (index < items.length) await run(items[index++]!);
    }
    await Promise.all([worker(), worker()]);
}

onMounted(() => parallel(rows, async row => {
    try {
        const review = await readShopReview(row.id);
        row.review = review;
        const missing = review.requires.filter(dep => !dep.installed);
        row.error = reviewIssue(review) || review.hostBlockers?.[0]?.message ||
            (review.offer ? 'This listing already exists. Manage it in Shop.' :
                missing.length ? 'First add ' + missing.map(dep => dep.name).join(', ') : '');
    } catch { row.error = 'Open this plugin separately to check its release and access.'; }
    row.state = row.error ? 'blocked' : 'ready';
}));

async function submit() {
    if (busy.value || loading.value || !targets.value.length || (needsPilot.value && !props.workspaceId) ||
        (plan.value && !canCharge.value)) return;
    const queue = targets.value;
    const target = props.workspaceId;
    if (needsPilot.value) rememberPilot(remember.value ? target : null);
    busy.value = true;
    emit('busy', true);
    submitted.value = true;
    for (const row of queue) row.state = 'queued';
    try {
        // Grants and acquisitions advance one shared, monotonic Marketplace
        // checkpoint. Out-of-order install responses can be rejected as replays.
        for (const row of queue) {
            const review = row.review!;
            row.state = 'running';
            row.error = '';
            row.report = '';
            try {
                const result = await row.installer.run(review, {
                    terms: plan.value ? 'plan' : 'free', workspaceId: review.workspaceId ?? target,
                    licenseConfirmed: false, keepConfirmed: false,
                });
                if (result.status === 'added') row.state = 'saved';
                else if (result.status === 'failed') {
                    row.error = result.message;
                    row.report = result.report ?? '';
                    row.state = result.recheck ? 'blocked' : 'failed';
                } else {
                    row.state = 'blocked';
                    row.error = result.status === 'setup' ? 'Finish setup separately in Shop.' :
                        'Review this plugin separately before continuing.';
                }
            } catch {
                row.error = 'The installation was interrupted. Retry to check its status.';
                row.state = 'failed';
            }
        }
    } finally {
        busy.value = false;
        emit('busy', false);
    }
}
</script>

<template>
    <section class="space-y-4">
        <h3 class="font-semibold">Review {{ rows.length }} plugins</h3>
        <div v-if="!submitted" class="flex flex-wrap items-center gap-2">
            <UButton color="neutral" :variant="plan ? 'soft' : 'solid'" :disabled="submitted" :aria-pressed="!plan" @click="plan = false">Free</UButton>
            <UButton color="neutral" :variant="plan ? 'solid' : 'soft'" :disabled="submitted || !canCharge" :aria-pressed="plan" @click="plan = true">In plan</UButton>
            <p v-if="!loading && !canCharge" class="text-sm text-(--ui-text-muted)">Plan access requires billing and licenses that allow charging without a separate decision.</p>
        </div>
        <div v-if="needsPilot && !submitted" class="space-y-2">
            <UButton color="neutral" variant="outline" @click="emit('workspace')">
                {{ workspaceName ? 'Test in ' + workspaceName : 'Choose a test workspace' }}
            </UButton>
            <UCheckbox v-if="workspaceId" v-model="remember" label="Use this test workspace next time on this browser" />
        </div>
        <p v-if="submitted" role="status" class="text-sm">{{ rows.filter(row => row.state === 'saved').length }} of {{ rows.length }} listings saved</p>
        <p v-else class="text-sm">Check each plugin’s permissions and costs. Adding a listing leaves the plugin off in the test workspace.</p>
        <ul class="divide-y divide-(--ui-border)">
            <li v-for="row in rows" :key="row.id" class="space-y-2 py-3 text-sm wrap-anywhere">
                <div class="flex justify-between gap-2">
                    <strong>{{ row.review?.name ?? row.id }} {{ row.review?.version }}</strong>
                    <span role="status" class="first-letter:uppercase">{{ row.state === 'running' ? ['Checking', 'Downloading', 'Testing', 'Installing', 'Listing'][row.installer.phase.value] : row.state === 'saved' ? 'Listing saved' : row.state }}</span>
                </div>
                <template v-if="row.review && !submitted">
                    <p>{{ row.review.publisherName }} · {{ row.review.license.expression }}</p>
                    <p v-if="row.review.trusted" class="font-medium">Trusted plugin with site-level access</p>
                    <ShopPermissions :permissions="row.review.permissions" />
                    <p v-if="row.review.hosts.length">Can connect to {{ row.review.hosts.join(', ') }}.</p>
                    <p v-if="row.review.externalCostNote">{{ row.review.externalCostNote }}</p>
                    <p v-for="warning in dependencyWarnings(row.review, plan ? 'plan' : 'free', plugins)" :key="warning">{{ warning }}</p>
                    <details><summary class="cursor-pointer">License</summary><pre class="max-h-40 overflow-auto whitespace-pre-wrap">{{ row.review.license.text }}</pre></details>
                </template>
                <p v-if="row.error" role="alert" class="text-(--ui-error)">{{ row.error }}</p>
                <details v-if="row.report"><summary>View diagnostics</summary><pre class="whitespace-pre-wrap">{{ row.report }}</pre></details>
            </li>
        </ul>
        <div class="sticky bottom-0 flex justify-end gap-2 bg-(--ui-bg) py-2">
            <UButton color="neutral" variant="soft" :disabled="busy" @click="submitted ? emit('done') : emit('back')">{{ submitted ? 'Done' : 'Back' }}</UButton>
            <UButton v-if="busy || !submitted || targets.length" color="neutral" :loading="busy" :disabled="busy || loading || !targets.length || (needsPilot && !workspaceId)" @click="submit">
                {{ busy ? 'Adding plugins…' : (submitted ? 'Retry failed' : 'Add to Shop') + ' (' + targets.length + ')' }}
            </UButton>
        </div>
    </section>
</template>
