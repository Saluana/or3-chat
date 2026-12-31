import { computed, onScopeDispose, ref, watch, type Ref } from 'vue';
import type { RemoteAccessAction, RemoteAccessStatus } from '~~/shared/remote-access/management';
import { desktopBridge, onPanelDismissed } from './shell';

/** Stay on the local workspace. Only the native host can authorize, copy or change a binding. */
export function useRemoteServer(active: Ref<boolean>) {
    const bridge = desktopBridge();
    const status = ref<RemoteAccessStatus>();
    const pending = ref<RemoteAccessAction>();
    const failed = ref<RemoteAccessAction>();
    const copyFailed = ref(false);
    function clearCopyFailure() { copyFailed.value = false; }
    const manageError = ref('');
    const statusFailed = ref(false);
    const error = computed(() => {
        if (statusFailed.value) return 'Couldn’t reach OR3 on this Mac. Try again.';
        if (copyFailed.value) return 'Couldn’t copy the remote link. Try again.';
        if (manageError.value) return manageError.value;
        if (!failed.value) return '';
        return 'Couldn’t confirm that change. Check the setting and try again.';
    });
    const open = ref(false);
    let refresh: ReturnType<typeof setTimeout> | undefined;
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
        pending.value = failed.value = undefined;
        clearCopyFailure();
        manageError.value = '';
        statusFailed.value = false;
    }
    async function act(action: RemoteAccessAction = 'status', id?: string) {
        if (!supported.value || !bridge?.remoteAccess || pending.value) return;
        const mine = ++generation;
        clearTimeout(refresh);
        if (action !== 'status') {
            pending.value = action;
            clearCopyFailure();
            manageError.value = '';
            if (action !== 'copy') failed.value = undefined;
            statusFailed.value = false;
        }
        try {
            const next = await bridge.remoteAccess(action, id);
            if (generation !== mine) return;
            // A poll can confirm reachability, but not that an earlier action succeeded.
            statusFailed.value = false;
            if (next.problem || next.state !== status.value?.state || next.mode !== status.value.mode) {
                failed.value = undefined;
                manageError.value = '';
                clearCopyFailure();
            }
            status.value = next;
            return next;
        } catch {
            // The invitation prompt must also explain that sharing remains on.
            if (generation !== mine) return;
            if (action === 'status') statusFailed.value = true;
            else if (action === 'copy') copyFailed.value = true;
            else if (action !== 'invite') failed.value = action;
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
        manageError.value = '';
        try { await bridge.openLink(status.value.manageUrl); }
        catch { manageError.value = 'Open Settings → Account → Remote access in OR3 on the web.'; }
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
    return { status, supported, pending, open, enabled, ready, summary, act, manageAddress, show, close, error, statusFailed, clearCopyFailure };
}
export type RemoteServer = ReturnType<typeof useRemoteServer>;
