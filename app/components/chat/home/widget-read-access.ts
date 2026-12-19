import { computed, ref, watch, type ComputedRef } from 'vue';
import { useEventListener } from '@vueuse/core';

// Remember a digest only. A change of identity, permissions, tool or
// arguments must remove the previous snapshot before requesting access.
export function useWidgetReadAccess(storage: ComputedRef<string>, signature: ComputedRef<string | undefined>) {
    const digest = ref('');
    const allowed = ref(false);
    const issue = ref('');
    function restore() {
        try { allowed.value = !!digest.value && localStorage.getItem(storage.value) === digest.value; }
        catch { allowed.value = false; }
    }
    watch(signature, async (key, _, cleanup) => {
        digest.value = issue.value = '';
        allowed.value = false;
        const controller = new AbortController();
        cleanup(() => controller.abort());
        if (!key) return;
        try {
            const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
            if (controller.signal.aborted) return;
            digest.value = Array.from(new Uint8Array(bytes)).join('-');
            restore();
        } catch { if (!controller.signal.aborted) issue.value = 'Use a secure connection to allow this read.'; }
    }, { immediate: true, flush: 'sync' });
    useEventListener('storage', restore);
    useEventListener(window, 'or3-widget-access', restore);
    // True until this device's approval for the current grant is known, so a
    // stored approval never flashes the consent prompt first.
    const checking = computed(() => !!signature.value && !digest.value && !issue.value);
    function permit(enable: boolean) {
        if (enable && !digest.value) return;
        try {
            if (enable) localStorage.setItem(storage.value, digest.value);
            else localStorage.removeItem(storage.value);
            issue.value = '';
            window.dispatchEvent(new Event('or3-widget-access'));
        } catch { issue.value = 'Could not save widget access on this device.'; }
    }
    return { digest, allowed, checking, issue, restore, permit };
}
