import { onBeforeUnmount, ref, shallowRef } from 'vue';
import { $fetch } from 'ofetch';
import type { ProLink } from '~~/shared/pro/connection';
import {
    exactVersion,
    type InstalledProVersion,
    type ProCompatibilityItem,
    type ProCompatibilityPage,
} from '~~/shared/pro/compatibility';
import { ADMIN_HEADERS } from './useAdminExtensions';

export function useProCompatibility(
    site: { link: ProLink; includedBefore: string | undefined },
    revision: () => string
) {
    const reports = shallowRef(new Map<string, ProCompatibilityItem>());
    const installed = shallowRef<InstalledProVersion[]>([]);
    const checked = ref('');
    const cursor = ref<string | null>(null);
    const pending = ref(false);
    const problem = ref('');
    const supported = ref(false);
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    function reset() {
        generation++;
        clearTimeout(expiry);
        reports.value = new Map();
        installed.value = [];
        checked.value = '';
        cursor.value = null;
        pending.value = false;
        supported.value = false;
        problem.value = '';
    }
    onBeforeUnmount(reset);
    function expire() {
        if (!site.includedBefore) return;
        const remaining = Date.parse(site.includedBefore) - Date.now();
        if (remaining <= 0) supported.value = false;
        else expiry = setTimeout(expire, Math.min(remaining, 2_000_000_000));
    }
    function find(
        row: Pick<InstalledProVersion, 'pluginId' | 'releaseId' | 'version'> & {
            envelopeDigest?: string | null;
        }
    ) {
        const match = reports.value.get(row.releaseId);
        if (
            match &&
            match.pluginId === row.pluginId &&
            match.version === row.version &&
            (row.envelopeDigest === undefined || row.envelopeDigest === match.envelopeDigest)
        )
            return match;
    }
    async function check(chatVersion: string, after?: string) {
        if (!after) reset();
        if (!site.includedBefore) return;
        if (!exactVersion(chatVersion)) {
            problem.value = 'Enter an exact Chat version, for example 0.1.144.';
            return;
        }
        const request = ++generation;
        pending.value = true;
        problem.value = '';
        try {
            const page = await $fetch<ProCompatibilityPage>('/api/admin/pro/compatibility', {
                headers: ADMIN_HEADERS,
                cache: 'no-store',
                redirect: 'error',
                retry: 0,
                timeout: 35000,
                query: { chatVersion, limit: 20, cursor: after },
            });
            if (generation !== request) return;
            const { purchase, siteId, role } = page.status;
            if (
                page.chatVersion !== chatVersion ||
                page.linkRevision !== revision() ||
                siteId !== site.link.siteId ||
                role !== site.link.role ||
                purchase.state !== 'owned' ||
                purchase.includedBefore !== site.includedBefore ||
                (!after && !page.installed) ||
                (after && checked.value !== chatVersion)
            )
                throw Error();
            const next = new Map(reports.value);
            for (const item of page.items) {
                if (next.has(item.releaseId)) throw Error();
                next.set(item.releaseId, item);
            }
            clearTimeout(expiry);
            supported.value = purchase.support === 'current';
            if (supported.value) expire();
            if (!after) installed.value = page.installed!;
            checked.value = chatVersion;
            reports.value = next;
            cursor.value = page.nextCursor;
        } catch {
            if (generation !== request) return;
            reset();
            problem.value =
                'Could not confirm compatibility. Refresh site status and try again before upgrading.';
        } finally {
            if (generation === request) pending.value = false;
        }
    }
    return {
        installed,
        checked,
        cursor,
        pending,
        problem,
        supported,
        check,
        find,
        reset,
    };
}
