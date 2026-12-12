import { computed, onBeforeUnmount, onMounted, ref, shallowRef, type Ref } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';
import { useConfirmDialog } from '~/composables/admin/useConfirmDialog';
import { shopAdminError } from '~/utils/admin/shop-offers';

/** Shop documents contain plain records, ordered arrays and JSON primitives. */
function sameShopDocument(left: unknown, right: unknown): boolean {
    if (left === right) return true;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
    if (Array.isArray(left)) {
        return Array.isArray(right) && left.length === right.length &&
            left.every((value, index) => sameShopDocument(value, right[index]));
    }
    if (Array.isArray(right)) return false;
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length &&
        keys.every((key) => Object.hasOwn(b, key) && sameShopDocument(a[key], b[key]));
}

const copyShopDocument = <T extends object>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** One editable Shop document. A refused save always keeps what is on screen. */
export function useShopDraft<T extends object>(path: '/api/admin/shop/storefront' | '/api/admin/shop/categories') {
    const draft = ref(null) as Ref<T | null>;
    const baseline = shallowRef(null) as Ref<T | null>;
    const revision = ref(0);
    const saving = ref(false);
    const failure = ref<{ message: string; conflict: boolean } | null>(null);
    const dirty = computed(() => draft.value !== null && !sameShopDocument(draft.value, baseline.value));
    const { confirm } = useConfirmDialog();
    let discardPending: Promise<boolean> | null = null;

    function reset(value: T, savedRevision: number) {
        baseline.value = copyShopDocument(value);
        draft.value = copyShopDocument(baseline.value);
        revision.value = savedRevision;
        failure.value = null;
    }

    async function save(): Promise<boolean> {
        if (!draft.value || saving.value) return false;
        saving.value = true;
        failure.value = null;
        const sent = copyShopDocument(draft.value);
        try {
            const saved = await $fetch<{ revision: number; value?: T }, typeof path>(path, {
                method: 'POST', headers: ADMIN_HEADERS, body: { expectedRevision: revision.value, value: sent },
            });
            revision.value = saved.revision;
            baseline.value = saved.value ?? sent;
            // A saved banner contains an image ID in place of the local upload.
            if (saved.value !== undefined && sameShopDocument(draft.value, sent)) {
                draft.value = copyShopDocument(saved.value);
            }
            return true;
        } catch (error) {
            const { code, message } = shopAdminError(error, 'Nothing was saved. Try again.');
            failure.value = { message, conflict: code === 'storefront_conflict' };
            return false;
        } finally {
            saving.value = false;
        }
    }

    function discard(): Promise<boolean> {
        if (saving.value) return Promise.resolve(false);
        if (!dirty.value) return Promise.resolve(true);
        if (discardPending) return discardPending;
        discardPending = confirm({
            title: 'Discard your changes?',
            message: 'The editor will return to the last saved version.',
            confirmText: 'Discard changes',
            danger: true,
        }).then((confirmed) => {
            if (confirmed && baseline.value) {
                draft.value = copyShopDocument(baseline.value);
                failure.value = null;
            }
            return confirmed;
        }).finally(() => {
            discardPending = null;
        });
        return discardPending;
    }

    const warn = (event: BeforeUnloadEvent) => { if (dirty.value) event.preventDefault(); };
    onMounted(() => window.addEventListener('beforeunload', warn));
    onBeforeUnmount(() => window.removeEventListener('beforeunload', warn));
    onBeforeRouteLeave(() => discard());

    return { draft, saving, failure, dirty, reset, save, discard };
}
