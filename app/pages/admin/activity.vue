<template>
    <div class="space-y-6">
        <header>
            <h1 class="text-2xl font-semibold">Activity</h1>
            <p class="mt-1 text-sm opacity-70">Who changed access, limits or settings, and why.</p>
        </header>

        <form class="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" @submit.prevent="reload">
            <UFormField label="Account or item ID"><UInput v-model="filters.targetId" :maxlength="200" class="w-full" /></UFormField>
            <UFormField label="Changed by"><UInput v-model="filters.actor" :maxlength="200" class="w-full" /></UFormField>
            <UFormField label="Action"><UInput v-model="filters.action" :maxlength="80" placeholder="e.g. pause.uploads" class="w-full" /></UFormField>
            <UFormField label="Since"><UInput v-model="filters.since" type="date" class="w-full" /></UFormField>
            <div class="flex items-end"><UButton type="submit" color="neutral" variant="soft" :loading="pending">Apply filters</UButton></div>
        </form>

        <UAlert v-for="source in failedSources" :key="source" color="error" :title="`${sourceLabels[source]} history unavailable`" :description="allFailed ? 'Try applying the filters again.' : 'Other sources are still shown.'" />
        <ul :class="{ invisible: !resolved }" class="space-y-1 text-xs opacity-70">
            <li v-for="source in activeSources" :key="source">
                {{ sourceLabels[source] }}: {{ failedSources.includes(source) ? 'unavailable' : coverage[source] ? `recorded since ${formatTime(coverage[source]!)}` : 'no records yet' }}{{ truncated[source] ? ' · older records are not shown' : '' }}
            </li>
        </ul>

        <div class="overflow-x-auto rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)]">
            <table :aria-busy="pending" :inert="pending" class="w-full min-w-[720px] text-sm">
                <thead class="bg-[var(--md-surface-container-low)] text-left">
                    <tr>
                        <th scope="col" class="p-3 font-medium">Time</th>
                        <th scope="col" class="p-3 font-medium">Action</th>
                        <th scope="col" class="p-3 font-medium">What</th>
                        <th scope="col" class="p-3 font-medium">Who</th>
                        <th scope="col" class="p-3 font-medium">Reason</th>
                        <th scope="col" class="p-3 font-medium">Result</th>
                    </tr>
                </thead>
                <tbody v-if="!resolved && !items.length" class="or3-loading-delay" aria-label="Loading activity">
                    <tr v-for="row in 5" :key="row" class="border-t border-[var(--md-outline-variant)]">
                        <td v-for="cell in 6" :key="cell" class="p-3"><USkeleton class="h-9" /></td>
                    </tr>
                </tbody>
                <tbody v-else>
                    <tr v-for="item in items" :key="`${item.source}:${item.operationId}`" class="border-t border-[var(--md-outline-variant)] align-top">
                        <td class="p-3 whitespace-nowrap">{{ formatTime(item.at) }}</td>
                        <td class="p-3">{{ actionLabels[item.action] ?? item.action }}<div class="text-xs opacity-60">{{ sourceLabels[item.source] }}</div></td>
                        <td class="p-3">
                            <NuxtLink v-if="item.target.kind === 'account'" :to="`/admin/customers/${encodeURIComponent(item.target.id)}`" class="font-mono text-xs underline-offset-2 hover:underline">{{ item.target.id }}</NuxtLink>
                            <span v-else class="font-mono text-xs">{{ item.target.kind }}: {{ item.target.id }}</span>
                        </td>
                        <td class="p-3">{{ item.actor }}</td>
                        <td class="p-3">{{ item.reason || '—' }}</td>
                        <td class="p-3">
                            <UBadge :color="item.outcome === 'completed' ? 'success' : item.outcome === 'failed' ? 'error' : 'warning'" variant="soft">{{ item.outcome }}</UBadge>
                            <div v-if="item.outcome === 'incomplete'" class="mt-1 text-xs opacity-70">Started but no result was recorded. Check the current state before retrying.</div>
                        </td>
                    </tr>
                    <tr v-if="!items.length && resolved && !allFailed"><td colspan="6" class="p-3 opacity-70">No activity found.</td></tr>
                </tbody>
            </table>
        </div>
        <div class="flex justify-end">
            <UButton v-if="resolved && hasMore" color="neutral" variant="soft" :disabled="pending" :loading="pending" @click="loadMore">Load older</UButton>
        </div>
    </div>
</template>

<script setup lang="ts">
import { actionLabels as accountActionLabels, formatTime } from '~/utils/admin/customer-display';

definePageMeta({ layout: 'admin', middleware: ['admin-auth'] });

type Source = 'admin' | 'billing';
interface Item { operationId: string; source: Source; at: number; actor: string; action: string; target: { kind: string; id: string }; reason: string | null; outcome: string }
interface Page { items: Item[]; nextCursor: string | null; coverageStart: number | null; truncated?: boolean }

const billingEnabled = useRuntimeConfig().public.hostedBillingEnabled === true;
const activeSources: Source[] = billingEnabled ? ['admin', 'billing'] : ['admin'];
const endpoints = { admin: '/api/admin/activity', billing: '/api/admin/hosted-billing/activity' } as const satisfies Record<Source, string>;
const sourceLabels: Record<Source, string> = { admin: 'Admin changes', billing: 'Billing changes' };
const actionLabels: Record<string, string> = {
    ...accountActionLabels,
    'pause.uploads': 'Uploads pause changed', 'pause.jobs': 'Background jobs pause changed',
    'pause.registrations': 'Registrations pause changed', 'pause.purchases': 'Purchases pause changed',
};
const route = useRoute();
const filters = reactive({ targetId: typeof route.query.targetId === 'string' ? route.query.targetId : '', actor: '', action: '', since: '' });
const items = ref<Item[]>([]);
const cursors = reactive<Record<Source, string | null | undefined>>({ admin: undefined, billing: undefined });
const coverage = reactive<Record<Source, number | null>>({ admin: null, billing: null });
const truncated = reactive<Record<Source, boolean>>({ admin: false, billing: false });
const failedSources = ref<Source[]>([]);
const pending = ref(false);
const allFailed = computed(() => activeSources.every(source => failedSources.value.includes(source)));
const hasMore = computed(() => activeSources.some(source => cursors[source] !== null && !failedSources.value.includes(source)));

const resolved = ref(false);
let revision = 0;
let applied = { ...filters };
onBeforeUnmount(() => { revision++; });

async function fetchSource(source: Source, cursor: string | undefined) {
    try {
        return await $fetch<Page, (typeof endpoints)[Source]>(endpoints[source], {
            credentials: 'include',
            query: {
                limit: 25, cursor, targetId: applied.targetId.trim() || undefined,
                actor: applied.actor.trim() || undefined, action: applied.action.trim() || undefined,
                since: applied.since ? new Date(applied.since).getTime() : undefined,
            },
        });
    } catch {
        return null;
    }
}

async function readPages(replace: boolean) {
    const request = ++revision;
    pending.value = true;
    if (replace) applied = { ...filters };
    const sources = activeSources.filter(source => replace || cursors[source] !== null);
    const pages = await Promise.all(sources.map(async source => ({
        source, page: await fetchSource(source, replace ? undefined : cursors[source] ?? undefined),
    })));
    if (request !== revision) return;
    if (replace) failedSources.value = [];
    const next = replace ? [] : items.value.slice();
    for (const { source, page } of pages) {
        if (!page) failedSources.value.push(source);
        cursors[source] = page?.nextCursor ?? null;
        coverage[source] = page?.coverageStart ?? null;
        truncated[source] = page?.truncated === true;
        if (page) next.push(...page.items.map(item => ({ ...item, source })));
    }
    items.value = next.sort((a, b) => b.at - a.at || (a.operationId < b.operationId ? 1 : -1));
    pending.value = false;
    resolved.value = true;
}
function loadMore() { if (!pending.value) void readPages(false); }
function reload() { void readPages(true); }
onMounted(reload);
</script>
