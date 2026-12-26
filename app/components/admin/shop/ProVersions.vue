<template>
    <section aria-label="Site versions" :aria-busy="busy" class="min-w-0 space-y-3 pt-3">
        <div class="flex flex-wrap gap-2" role="group" aria-label="Version history">
            <UButton
                v-for="filter in visibleFilters"
                :key="filter.value"
                color="neutral"
                :variant="mode === filter.value ? 'solid' : 'soft'"
                :aria-pressed="mode === filter.value"
                :aria-disabled="busy"
                @click="load(filter.value)"
                >{{ filter.label }}</UButton
            >
        </div>
        <p class="text-xs text-[var(--md-on-surface-variant)]">
            <template v-if="includedBefore">
                Saving a version for {{ link.label }} doesn’t install or list it. You approve those steps
                separately.
            </template>
            <template v-else>
                Only previously saved versions for {{ link.label }} can be reviewed. You can’t save
                new versions.
            </template>
        </p>
        <p
            ref="notice"
            tabindex="-1"
            role="status"
            class="text-xs text-[var(--md-on-surface-variant)] empty:hidden"
        >
            {{ status }}
        </p>
        <p v-if="error" role="alert" class="text-error">{{ error }}</p>
        <ProUpgrade
            v-if="revision && includedBefore"
            :key="revision + inventoryRevision"
            :link="link"
            :included-before="includedBefore"
            :revision="revision"
            :current="current"
        />
        <p v-if="problem" role="status" class="text-sm">{{ problem }}</p>
        <UButton
            v-if="reportCursor"
            color="neutral"
            variant="soft"
            :disabled="pending"
            @click="check(current, reportCursor)"
            >Load more current reports</UButton
        >
        <ul
            v-if="rows.length"
            :inert="busy"
            class="divide-y divide-[var(--md-outline-variant)] rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)] px-4"
        >
            <li
                v-for="row in rows"
                :key="row.releaseId"
                :data-pro-release="row.releaseId"
                class="flex min-w-0 flex-wrap items-center justify-between gap-3 py-3"
            >
                <div class="min-w-0 flex-1 basis-56 space-y-1">
                    <h3 class="flex flex-wrap items-baseline gap-x-2 text-base font-semibold">
                        {{ name(row.pluginId) }}
                        <span class="font-mono text-sm font-normal">{{ row.version }}</span>
                    </h3>
                    <p class="text-xs text-[var(--md-on-surface-variant)]">
                        {{ row.pluginId }} · Published
                        <time :datetime="row.publishedAt" :title="row.publishedAt">{{
                            published(row.publishedAt)
                        }}</time>
                    </p>
                    <div class="flex flex-wrap gap-2 text-xs font-medium">
                        <span v-if="latest.get(row.pluginId) === row.releaseId" class="text-primary"
                            >Latest included</span
                        >
                        <span v-else-if="row.available">{{
                            mode === 'releases' ? 'Included' : 'Available'
                        }}</span>
                        <span v-if="row.reason === 'critical-fix'">Critical fix</span>
                        <span v-if="row.acquisitionId">Saved</span>
                        <span v-if="installed.has(row.releaseId)" class="text-success">Installed</span>
                        <span v-if="!row.available" class="text-error">Blocked</span>
                    </div>
                    <ProReport
                        v-if="checked"
                        :report="currentReport(row)"
                        :chat-version="current"
                        :supported="supported"
                    />
                    <p v-if="!row.available" class="text-xs">
                        {{ blockMessage(row) }} Choose another version or contact support with
                        {{ row.releaseId }}.
                    </p>
                </div>
                <UButton
                    v-if="row.available && (row.acquisitionId || mode === 'releases')"
                    color="neutral"
                    variant="outline"
                    :aria-disabled="busy"
                    :aria-label="`${action(row)} · ${row.pluginId} ${row.version}`"
                    @click="choose(row)"
                    >{{ action(row) }}</UButton
                >
            </li>
        </ul>
        <UButton
            v-if="cursor"
            color="neutral"
            variant="soft"
            :aria-disabled="busy"
            @click="load(mode, cursor)"
            >Show more versions</UButton
        >
        <details v-if="outside.length || guidanceCursor" class="space-y-3">
            <summary ref="guidanceHeading" class="cursor-pointer py-2 font-medium">
                {{
                    outside.length
                        ? 'Versions outside your window (' +
                          outside.length +
                          (guidanceCursor ? '+' : '') +
                          ')'
                        : 'Check other publications'
                }}
            </summary>
            <ul class="divide-y divide-[var(--md-outline-variant)]">
                <li v-for="item in outside" :key="item.releaseId" class="space-y-1 py-3">
                    <h3 class="font-semibold">{{ name(item.pluginId) }} · {{ item.version }}</h3>
                    <p class="text-xs text-[var(--md-on-surface-variant)]">
                        {{ item.pluginId }} · Published {{ published(item.publishedAt) }}
                    </p>
                    <p>{{ publicationNote(item) }}</p>
                    <p v-if="item.access?.free">
                        Free in
                        <ULink to="/admin/shop/plugins" class="underline">Shop → Plugins</ULink>. No
                        renewal needed.
                    </p>
                    <p v-else>
                        Check Orders and receipts in Marketplace for this site’s coverage dates.<template
                            v-if="item.access?.individual || item.access?.plusIncluded"
                        >
                            For personal use, check your
                            <ULink to="/chat?dashboard=library" class="underline"
                                >Marketplace Library</ULink
                            >
                            for {{ personalOptions(item) }}.</template
                        >
                    </p>
                </li>
            </ul>
            <p v-if="!outside.length">More publications are available to check.</p>
            <UButton
                v-if="guidanceCursor"
                color="neutral"
                variant="soft"
                :aria-disabled="checking"
                @click="loadGuidance(guidanceCursor)"
                >Check more publications</UButton
            >
            <p v-if="guidanceError" role="status">Could not check more publications. Try again later.</p>
        </details>
        <AddPluginDialog
            v-if="selection"
            v-model:open="open"
            :plugin-id="selection.pluginId"
            :saved="selection.query"
            :compatibility="find({ ...selection.query, pluginId: selection.pluginId })"
            :supported="supported"
            :site-label="link.label"
            :plugins="plugins"
            @added="added"
            @closed="selection = null"
        />
    </section>
</template>

<script setup lang="ts">
import {
    computed,
    defineAsyncComponent,
    nextTick,
    onMounted,
    onBeforeUnmount,
    ref,
    shallowRef,
} from 'vue';
import { version as current } from '~~/package.json';
import ProUpgrade from './ProUpgrade.vue';
import ProReport from './ProReport.vue';
import { useProCompatibility } from '~/composables/admin/useProCompatibility';
import { $fetch } from 'ofetch';
import type { AdminShop, AdminShopPlugin } from '~~/server/api/admin/shop/offers/index.get';
import type { ProGuidanceItem, ProGuidancePage } from '~~/shared/pro/guidance';
import type { ProLink, ProPurchase } from '~~/shared/pro/connection';
import type {
    ProAcquireResponse,
    ProAcquisitionPage,
    ProRelease,
    ProReleasePage,
    ProReviewQuery,
} from '~~/shared/pro/releases';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';

const AddPluginDialog = defineAsyncComponent(() => import('./AddPluginDialog.vue'));
const props = defineProps<{ link: ProLink; purchase: ProPurchase }>();
const filters = [
    { value: 'releases', label: 'Included versions' },
    { value: 'acquisitions', label: 'Previously saved' },
] as const;
type Mode = (typeof filters)[number]['value'];
// ProConnection remounts this panel on link, purchase or coverage changes.
const includedBefore = props.purchase.state === 'owned' ? props.purchase.includedBefore : undefined;
const visibleFilters = includedBefore ? filters : [filters[1]];
const mode = ref<Mode>(includedBefore ? 'releases' : 'acquisitions');
onMounted(() => void load(mode.value));
const cursor = ref<string | null>(null);
const revision = ref('');
const inventoryRevision = ref(0);
const {
    check,
    find,
    installed: localVersions,
    checked,
    supported,
    pending,
    problem,
    cursor: reportCursor,
    reset,
} = useProCompatibility({ link: props.link, includedBefore }, () => revision.value);
function currentReport(row: ProRelease) {
    const local = localVersions.value.find((item) => item.releaseId === row.releaseId);
    const report = find(row);
    if (!report || (local && !find(local)) || (!row.available && report.safety === 'ok')) return;
    return report;
}
const rows = ref<ProRelease[]>([]);
const plugins = shallowRef<AdminShopPlugin[]>([]);
const busy = ref(false);
const error = ref('');
const status = ref('');
const notice = ref<HTMLElement>();
const guidanceHeading = ref<HTMLElement>();
const selection = shallowRef<{
    pluginId: string;
    query: ProReviewQuery;
} | null>(null);
const open = ref(false);
let disposed = false;
onBeforeUnmount(() => {
    disposed = true;
});

const published = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });
function name(id: string) {
    const known = plugins.value.find((plugin) => plugin.pluginId === id)?.name;
    return known && known !== id
        ? known
        : id
              .replace(/^or3[.-]/, '')
              .split(/[._-]+/)
              .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
              .join(' ');
}
const guidance = shallowRef(new Map<string, ProGuidanceItem>());
const outside = computed(() =>
    Array.from(guidance.value.values()).filter(
        (item) =>
            item.state === 'outside-window' &&
            !rows.value.some((row) => row.releaseId === item.releaseId)
    )
);
const guidanceCursor = ref<string | null>(null);
const checking = ref(false);
const guidanceError = ref(false);
let generation = 0;
function resetGuidance() {
    generation++;
    checking.value = false;
    guidanceError.value = false;
    guidance.value = new Map();
    guidanceCursor.value = null;
}
function publicationNote(item: ProGuidanceItem) {
    if (!includedBefore || !item.firstPublishedAt) return 'This version falls outside your coverage.';
    if (Date.parse(item.firstPublishedAt) >= Date.parse(includedBefore))
        return (
            'This plugin first appeared outside your window on ' + published(item.firstPublishedAt) + '.'
        );
    return (
        'This update falls outside your window. The plugin first appeared on ' +
        published(item.firstPublishedAt) +
        '.'
    );
}
function personalOptions(item: ProGuidanceItem) {
    return [
        item.access?.plusIncluded && 'Plus access',
        item.access?.individual && 'an individual purchase',
    ]
        .filter(Boolean)
        .join(' or ');
}
function blockMessage(row: ProRelease) {
    const item = guidance.value.get(row.releaseId);
    if (
        item?.state === 'blocked' &&
        item.acquisitionId === row.acquisitionId &&
        item.pluginId === row.pluginId &&
        item.version === row.version
    )
        return item.blockReason === 'safety'
            ? 'Marketplace placed a safety hold on this version.'
            : 'Marketplace could not verify this version.';
    return 'Marketplace blocked this version.';
}
async function loadGuidance(after?: string) {
    if (checking.value || disposed) return;
    const request = generation;
    const focused = document.activeElement;
    checking.value = true;
    guidanceError.value = false;
    try {
        const page = await $fetch<ProGuidancePage>('/api/admin/pro/guidance', {
            ...options,
            query: { limit: 50, cursor: after },
        });
        if (
            disposed ||
            request !== generation ||
            page.linkRevision !== revision.value ||
            page.status.siteId !== props.link.siteId ||
            page.status.role !== props.link.role ||
            page.status.purchase.state !== 'owned' ||
            page.status.purchase.includedBefore !== includedBefore
        )
            return;
        const next = new Map(guidance.value);
        for (const item of page.items) next.set(item.releaseId, item);
        guidance.value = next;
        guidanceCursor.value = page.nextCursor;
        if (after && !page.nextCursor) {
            await nextTick();
            if (!disposed && focused && !focused.isConnected && document.activeElement === document.body)
                (guidanceHeading.value ?? notice.value)?.focus();
        }
    } catch {
        if (request === generation) guidanceError.value = true;
    } finally {
        if (request === generation) checking.value = false;
    }
}

const action = (row: ProRelease) => (row.acquisitionId ? 'Review saved version' : 'Save for review');
const installed = computed(() => new Set(plugins.value.map((plugin) => plugin.release?.releaseId)));
const latest = computed(() => {
    // Included pages are newest publication first. Receipt history is ordered by acquisition instead.
    const result = new Map<string, string>();
    if (mode.value === 'releases') {
        for (const row of rows.value) {
            if (row.available && !result.has(row.pluginId)) result.set(row.pluginId, row.releaseId);
        }
    }
    return result;
});
const options = {
    headers: ADMIN_HEADERS,
    cache: 'no-store',
    redirect: 'error',
    retry: 0,
    timeout: 35000,
} as const;
async function load(filter: Mode, after?: string) {
    if (busy.value || (filter === 'releases' && !includedBefore)) return;
    busy.value = true;
    error.value = '';
    const focused = document.activeElement;
    status.value = 'Checking versions…';
    try {
        const [page, shop] = await Promise.all([
            $fetch<ProReleasePage | ProAcquisitionPage>('/api/admin/pro/' + filter, {
                ...options,
                query: { limit: 20, cursor: after },
            }),
            after ? undefined : $fetch<AdminShop>('/api/admin/shop/offers', options),
        ]);
        if (disposed) return;
        if (
            page.status.siteId !== props.link.siteId ||
            page.status.role !== props.link.role ||
            page.status.purchase.state !== props.purchase.state ||
            (page.status.purchase.state === 'owned' &&
                page.status.purchase.includedBefore !== includedBefore) ||
            (filter === 'acquisitions') !== ('acquisitions' in page) ||
            (after && page.linkRevision !== revision.value)
        ) {
            resetGuidance();
            reset();
            revision.value = '';
            rows.value = [];
            cursor.value = null;
            status.value = '';
            error.value =
                'Site access changed. Refresh status and check the connected site before continuing.';
            return;
        }
        if (!after) {
            resetGuidance();
            reset();
            mode.value = filter;
            rows.value = [];
        }
        if (shop) plugins.value = shop.plugins;
        revision.value = page.linkRevision;
        if (!after && includedBefore) {
            void loadGuidance();
            void check(current);
        }
        cursor.value = page.nextCursor;
        rows.value.push(...('releases' in page ? page.releases : page.acquisitions));
        status.value = rows.value.length
            ? `Showing ${rows.value.length} ${rows.value.length === 1 ? 'version' : 'versions'}.`
            : filter === 'releases'
              ? 'No versions are available. Refresh status or check Marketplace.'
              : includedBefore
                ? 'Nothing saved yet. Choose Included versions to review a release.'
                : 'No versions have been saved for this site.';
    } catch {
        if (disposed) return;
        resetGuidance();
        reset();
        rows.value = [];
        revision.value = '';
        cursor.value = null;
        status.value = '';
        error.value = 'Could not check versions. Refresh status, then select the list again.';
    } finally {
        busy.value = false;
        if (after) {
            await nextTick();
            if (!disposed && focused && !focused.isConnected && document.activeElement === document.body)
                notice.value?.focus();
        }
    }
}

async function choose(row: ProRelease) {
    if (busy.value || !row.available || disposed) return;
    if (!row.acquisitionId && (mode.value !== 'releases' || !includedBefore)) return;
    busy.value = true;
    error.value = '';
    status.value = 'Opening this version…';
    const body = {
        siteId: props.link.siteId,
        linkRevision: revision.value,
        releaseId: row.releaseId,
    };
    try {
        if (!row.acquisitionId) {
            const saved = await $fetch<ProAcquireResponse>('/api/admin/pro/acquire', {
                ...options,
                method: 'POST',
                body,
            });
            if (disposed) return;
            if (
                saved.siteId !== body.siteId ||
                saved.linkRevision !== body.linkRevision ||
                saved.releaseId !== body.releaseId ||
                !saved.acquisitionId
            )
                throw new Error('Unexpected receipt');
            row.acquisitionId = saved.acquisitionId;
        }
        selection.value = {
            pluginId: row.pluginId,
            query: {
                ...body,
                kind: 'site-pro',
                version: row.version,
                acquisitionId: row.acquisitionId,
            },
        };
        open.value = true;
        status.value = '';
    } catch {
        status.value = '';
        error.value =
            'Could not verify this version. Refresh status and check Previously saved before trying again.';
    } finally {
        busy.value = false;
    }
}

async function added(message: string) {
    open.value = false;
    status.value = message;
    inventoryRevision.value++;
    if (includedBefore) void check(current);
    try {
        plugins.value = (await $fetch<AdminShop>('/api/admin/shop/offers', options)).plugins;
    } catch {
        error.value = 'Refresh the list to see the installed version.';
    }
}
</script>
