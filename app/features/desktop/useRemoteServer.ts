import { computed, onScopeDispose, ref, watch, type Ref } from 'vue';
import type { RemoteAccessAction, RemoteAccessStatus } from '~~/shared/remote-access/management';
import { desktopBridge, onPanelDismissed } from './shell';

/** Stay on the local workspace. Only the native host can authorize, copy or change a binding. */
export function useRemoteServer(active: Ref<boolean>) {
    const bridge = desktopBridge();
    const status = ref<RemoteAccessStatus>();
    const pending = ref<RemoteAccessAction>();
    const error = ref('');
    const open = ref(false);
    const copied = ref(false);
    let refresh: ReturnType<typeof setTimeout> | undefined;
    let reset: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    const supported = computed(() => active.value && !!bridge?.remoteAccess);
    const enabled = computed(() => !!status.value && status.value.mode !== 'off');
    const ready = computed(() => enabled.value && status.value?.state === 'ready' && !!status.value.origin);
    const summary = computed(() => {
        if (error.value) return error.value;
        if (!status.value) return 'Checking…';
        if (status.value.problem) return status.value.problem;
        switch (status.value.state) {
            case 'authorizing': return 'Continue in your browser';
            case 'ready': return status.value.mode === 'shared' ? 'Shared' : 'Private';
            case 'connecting': return 'Connecting…';
            case 'unavailable': return 'Mac unavailable';
            case 'expired': return 'Reconnect your OR3 account';
            default: return 'Use this Mac from another device';
        }
    });
    function clear() {
        ++generation;
        clearTimeout(refresh);
        clearTimeout(reset);
        pending.value = undefined;
        copied.value = false;
    }
    async function act(action: RemoteAccessAction = 'status', id?: string) {
        if (!supported.value || !bridge?.remoteAccess || pending.value) return;
        const mine = ++generation;
        clearTimeout(refresh);
        if (action !== 'status') pending.value = action;
        error.value = '';
        try {
            const next = await bridge.remoteAccess(action, id);
            if (generation !== mine) return;
            status.value = next;
            if (action === 'copy' && !next.problem && ready.value) {
                copied.value = true;
                clearTimeout(reset);
                reset = setTimeout(() => { copied.value = false; }, 2000);
            }
            return next;
        } catch {
            // The invitation prompt must also explain that sharing remains on.
            if (generation === mine && action !== 'invite') error.value = 'Couldn’t reach OR3 on this Mac. Try again.';
        } finally {
            if (generation === mine) {
                pending.value = undefined;
                if (open.value) refresh = setTimeout(() => void act(), status.value?.pairing || !ready.value ? 1500 : 5000);
            }
        }
    }
    function close() {
        open.value = false;
        clearTimeout(refresh);
    }
    async function manageAddress() {
        if (!bridge || !status.value?.manageUrl) return;
        try { await bridge.openLink(status.value.manageUrl); }
        catch { error.value = 'Open Settings → Account → Remote access in OR3 on the web.'; }
    }
    onPanelDismissed(close);
    onScopeDispose(clear);
    watch(supported, available => {
        clear();
        status.value = undefined;
        if (available) void act();
        else close();
    }, { immediate: true });
    function isOpen() { return open.value; }
    async function show() {
        open.value = true;
        const current = await act();
        if (isOpen() && current?.state === 'ready' && !current.pairing && !current.approval && !current.devices.length) {
            await act('pair');
        }
    }
    return { status, supported, pending, open, enabled, ready, summary, act, manageAddress, show, close, copied, error };
}
export type RemoteServer = ReturnType<typeof useRemoteServer>;
