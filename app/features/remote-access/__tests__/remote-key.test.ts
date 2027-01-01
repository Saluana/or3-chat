import { afterEach, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { persistUserApiKey } from '~/core/auth/useUserApiKey';
import { useOpenRouterAuth } from '~/core/auth/useOpenrouter';
import RemoteKey from '../RemoteKey.vue';

// Use the shared reactive useState stub instead of setup-app's per-call snapshot.
vi.mock('#imports', async importOriginal => importOriginal<typeof import('#imports')>());
vi.mock('~/utils/remote-access', async importOriginal => ({
    ...await importOriginal<typeof import('~/utils/remote-access')>(),
    isRemoteAccess: () => true,
}));
vi.mock('~/composables/agents/agentTransport', () => ({ agentClientKind: () => 'browser' }));
vi.mock('~/composables/auth/useSessionContext', () => ({ useSessionContext: () => ({}) }));
vi.mock('~/core/auth/useUserApiKey', () => ({
    isValidOpenRouterKeyFormat: (input: string) => input.startsWith('sk-or-'),
    persistUserApiKey: vi.fn(),
}));

enableAutoUnmount(afterEach);
function mountDialog() {
    return mount(RemoteKey, {
        global: { stubs: {
            UModal: {
                props: ['open'],
                emits: ['update:open', 'after:leave'],
                template: `<div v-if="open"><button class="close" @click="$emit('update:open', false); $emit('after:leave')" /><slot name="body" /></div>`,
            },
            UFormField: { props: ['error'], template: '<label><slot />{{ error }}</label>' },
            UInput: {
                props: ['modelValue'],
                template: `<input :value="modelValue" @input="$emit('update:modelValue', $event.target.value)" />`,
            },
            UButton: { template: '<button><slot /></button>' },
        } },
    });
}

it('opens after a slow remote key dialog mount without requiring a second Connect tap', async () => {
    vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: true, authProvider: 'mac-remote' } }));
    try {
        const auth = useOpenRouterAuth();
        await auth.startLogin();
        const view = mountDialog();
        await flushPromises();
        expect(view.find('form').exists()).toBe(true);
        await view.get('.close').trigger('click');
        expect(view.find('form').exists()).toBe(false);
        await auth.startLogin();
        await flushPromises();
        expect(view.get('input').element.value).toBe('');
        await view.get('.close').trigger('click');
    } finally { vi.unstubAllGlobals(); }
});

async function startSave() {
    const pending = Promise.withResolvers<void>();
    vi.mocked(persistUserApiKey).mockReset().mockReturnValueOnce(pending.promise);
    const view = mountDialog();
    const open = async () => {
        window.dispatchEvent(new Event('or3:remote-add-key'));
        await flushPromises();
    };
    await open();
    await view.get('input').setValue('sk-or-test-first');
    await view.get('form').trigger('submit');
    return { view, open, pending };
}

it('keeps edits during a slow Mac key save and serializes repeated submits', async () => {
    const { view, pending } = await startSave();
    await view.get('input').setValue('sk-or-test-second');
    await view.get('form').trigger('submit');
    expect(persistUserApiKey).toHaveBeenCalledOnce();
    pending.resolve();
    await flushPromises();
    expect(view.get('input').element.value).toBe('sk-or-test-second');
    await view.get('form').trigger('submit');
    await flushPromises();
    expect(persistUserApiKey).toHaveBeenLastCalledWith('sk-or-test-second');
    expect(view.find('form').exists()).toBe(false);
});

it.each([false, true])('isolates reopened key input from a dismissed save (failure %s)', async failure => {
    const { view, open, pending } = await startSave();
    await view.get('.close').trigger('click');
    await open();
    expect(view.get('input').element.value).toBe('');
    await view.get('input').setValue('sk-or-test-second');
    if (failure) pending.reject(new Error('offline'));
    else pending.resolve();
    await flushPromises();
    expect(view.get('input').element.value).toBe('sk-or-test-second');
    expect(view.text()).not.toContain('Couldn’t save this key');
    vi.mocked(persistUserApiKey).mockRejectedValueOnce(new Error('offline'));
    await view.get('form').trigger('submit');
    await flushPromises();
    expect(view.text()).toContain('Couldn’t save this key');
    expect(view.get('input').element.value).toBe('sk-or-test-second');
});
