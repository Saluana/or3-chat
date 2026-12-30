import { testRuntimeConfig } from '../../../../tests/setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { defineComponent, nextTick, shallowRef } from 'vue';
import Dexie from 'dexie';
import { getDb, getWorkspaceDb, setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { getKvByName, setKvByName } from '~/db/kv';
import { setHookEngine, useHooks } from '~/core/hooks/useHooks';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { DEFAULT_AI_SETTINGS, useAiSettings } from '~/composables/chat/useAiSettings';
import { MODELS_CACHE_KEY, useModelStore } from '~/composables/chat/useModelStore';
import { DASHBOARD_SUBPAGE_KEY, type DashboardSubpage } from '~/core/dashboard/dashboard-navigation-types';

vi.mock('@openrouter/sdk/sdk/models.js', () => ({
    Models: class { list = async () => ({
        async *[Symbol.asyncIterator]() { yield { result: { data: [] } }; },
    }); },
}));
import AiPage from '../AiPage.vue';

// The shared test setup replaces UInput with a div. This adapter preserves
// the native input/update contract; settings and persistence remain real.
const Input = defineComponent({
    props: ['modelValue'], emits: ['update:modelValue'],
    template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
});
const FastSelect = defineComponent({ props: ['modelValue', 'items'], emits: ['update:modelValue'], template: '<select />' });
let wrapper: VueWrapper | undefined;
// The dashboard shell's sub-page slot: its title and back link.
const subpage = shallowRef<DashboardSubpage | null>(null);
let workspace: string;
let dispose: (() => void) | undefined;
const otherWorkspaces = new Set<string>();
const input = () => wrapper!.get<HTMLInputElement>('#dashboard-ai-max-context-input');
async function savedMaximum() {
    return JSON.parse((await getKvByName('ai_settings'))!.value!).maxContextTokens;
}
const prompt = () => wrapper!.get<HTMLTextAreaElement>('#dashboard-ai-master-textarea');
async function savedPrompt() {
    return JSON.parse((await getKvByName('ai_settings'))!.value!).masterSystemPrompt;
}
async function openPage() {
    wrapper = mount(AiPage, { global: { provide: { [DASHBOARD_SUBPAGE_KEY as symbol]: subpage }, stubs: {
        USelectMenu: FastSelect,
        USelect: FastSelect,
        UInput: Input, UTextarea: { template: '<textarea />' },
        ChatModelVariantSelect: { template: '<select />' },
    } } });
    await nextTick();
    await useModelStore().fetchModels();
    await vi.waitFor(async () => expect(await getKvByName(MODELS_CACHE_KEY)).toBeTruthy());
    return wrapper;
}
// Each setting opens from its row on the AI Settings list.
async function show(view: 'model' | 'prompt' | 'variant' | 'fast' | 'decision' | 'context') {
    await wrapper!.get(`#dashboard-ai-${view}-row`).trigger('click');
}
async function back() {
    subpage.value!.back();
    await nextTick();
}
// The maximum saves when the field loses focus.
async function save(value: string) {
    await input().setValue(value);
    await input().trigger('blur');
}
beforeEach(async () => {
    // This suite scripts the local SDK catalog transport.
    testRuntimeConfig.value.public.ssrAuthEnabled = false;
    workspace = `dashboard-context-${crypto.randomUUID()}`;
    setHookEngine(createTypedHookEngine(createHookEngine()));
    await setActiveWorkspaceDb(workspace).open();
    localStorage.clear();
    await useModelStore().invalidate();
    await useAiSettings().ensureLoaded();
});
afterEach(async () => {
    testRuntimeConfig.value.public.ssrAuthEnabled = true;
    wrapper?.unmount(); wrapper = undefined;
    subpage.value = null;
    dispose?.(); dispose = undefined;
    vi.restoreAllMocks();
    const names = [workspace, ...otherWorkspaces].map((id) => [id, getWorkspaceDb(id).name] as const);
    setActiveWorkspaceDb(null);
    for (const [id, name] of names) { evictWorkspaceDb(id); await Dexie.delete(name); }
    otherWorkspaces.clear();
    setHookEngine(null);
});

// Native admission consumes this workspace setting; retain its real KV owner.
describe('Dashboard context maximum through real KV', () => {
    it('exposes the optional maximum and retains existing controls', async () => {
        await openPage();
        expect(wrapper!.get('#dashboard-ai-context-row').text()).toContain('Model limit');
        await show('context');
        expect(subpage.value?.title).toBe('Context limit');
        expect(wrapper!.get('#dashboard-ai-context-section').isVisible()).toBe(true);
        expect(input().element.value).toBe('');
        expect(input().attributes('placeholder')).toBe('Use model limit');
        expect(wrapper!.get('label[for="dashboard-ai-max-context-input"]').text()).toBe('Maximum context tokens');
        await back();
        expect(subpage.value).toBeNull();
        expect(wrapper!.find('#dashboard-ai-context-section').exists()).toBe(false);
        await show('prompt');
        expect(wrapper!.find('#dashboard-ai-master-textarea').exists()).toBe(true);
        await back();
        await show('model');
        expect(wrapper!.find('#dashboard-ai-model-last-selected-btn').exists()).toBe(true);
        wrapper!.unmount(); wrapper = undefined;
        expect(subpage.value).toBeNull();
    });

    it('persists a large maximum across reload and keeps it when the default model changes', async () => {
        await openPage();
        await show('context');
        await save('2000000');
        await vi.waitFor(async () => expect(await savedMaximum()).toBe(2_000_000));
        await useAiSettings().set({ fixedModelId: 'small-window/model', defaultModelMode: 'fixed' });
        expect(await savedMaximum()).toBe(2_000_000);
        wrapper!.unmount();
        await openPage();
        await show('context');
        expect(input().element.value).toBe('2000000');
    });

    it('saves blank as model limit and full reset restores null', async () => {
        await useAiSettings().set({ maxContextTokens: 100_000 });
        await openPage();
        await show('context');
        await save('');
        await vi.waitFor(async () => expect(await savedMaximum()).toBeNull());
        await save('250000');
        await vi.waitFor(async () => expect(await savedMaximum()).toBe(250_000));
        await back();
        await wrapper!.get('#dashboard-ai-reset-btn').trigger('click');
        await vi.waitFor(async () => expect(await savedMaximum()).toBeNull());
        await show('context');
        expect(input().element.value).toBe('');
    });

    it('clears an unsaved maximum on Reset when the stored maximum is already null', async () => {
        await openPage();
        expect(useAiSettings().settings.value.maxContextTokens).toBeNull();
        await show('context');
        await input().setValue('250000');
        await back();
        await wrapper!.get('#dashboard-ai-reset-btn').trigger('click');
        await vi.waitFor(async () => expect(await savedMaximum()).toBeNull());
        await nextTick();
        await show('context');
        expect(input().element.value).toBe('');
    });

    it('announces a failed visible Reset and allows retry without exposing the dormant maximum', async () => {
        await useAiSettings().set({ maxContextTokens: 175_000, masterSystemPrompt: 'Keep this prompt' });
        await openPage();
        const failure = vi.spyOn(getDb().kv, 'put').mockRejectedValueOnce(new Error('Scripted Reset write failure'));
        await wrapper!.get('#dashboard-ai-reset-btn').trigger('click');
        await vi.waitFor(() => {
            const alert = wrapper!.get('#dashboard-ai-reset-section [role="alert"]');
            expect(alert.isVisible()).toBe(true);
            expect(alert.text()).toMatch(/could not reset.*retry/i);
        });
        expect(failure).toHaveBeenCalled();
        expect(await savedMaximum()).toBe(175_000);
        expect(wrapper!.get('#dashboard-ai-context-row').text()).toContain((175_000).toLocaleString());
        expect(wrapper!.get('#dashboard-ai-reset-btn').attributes('disabled')).toBeUndefined();
        failure.mockRestore();
        await wrapper!.get('#dashboard-ai-reset-btn').trigger('click');
        await vi.waitFor(async () => expect(await savedMaximum()).toBeNull());
        expect(wrapper!.find('#dashboard-ai-reset-section [role="alert"]').exists()).toBe(false);
        expect(useAiSettings().settings.value.masterSystemPrompt).toBe('');
    });

    it('shows accessible validation and preserves the saved value for invalid input', async () => {
        await useAiSettings().set({ maxContextTokens: 175_000 });
        await openPage();
        await show('context');
        for (const invalid of ['0', '-1', '1.5', 'Infinity', 'NaN', '9007199254740992', 'words']) {
            await save(invalid);
            expect(input().attributes('aria-invalid')).toBe('true');
            expect(input().attributes('aria-describedby')).toContain('ai-max-context-error');
            expect(wrapper!.get('#ai-max-context-error').attributes('role')).toBe('alert');
            expect(wrapper!.get('#ai-max-context-error').text()).toMatch(/positive.*integer/i);
            expect(await savedMaximum()).toBe(175_000);
        }
    });

    it('rejects mixed text without clearing or reinterpreting the limit', async () => {
        await useAiSettings().set({ maxContextTokens: 175_000 });
        await openPage();
        await show('context');
        await input().setValue('12xyz34');
        expect((input().element as HTMLInputElement).value).toBe('175000');
        await input().trigger('blur');
        expect(await savedMaximum()).toBe(175_000);
    });

    it('lists current OpenRouter decision models and filters chat-only models', async () => {
        await openPage();
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ data: [
            { id: 'test/decision', name: 'Decision', endpoints: ['/api/v1/decisions'] },
            { id: 'test/chat', name: 'Chat', endpoints: ['/api/v1/chat/completions'] },
        ] }));
        await show('decision');
        await vi.waitFor(() => {
            const items = wrapper!.getComponent<typeof FastSelect>('#dashboard-decision-model').props('items');
            expect(items).toContainEqual({ value: 'test/decision', label: 'Decision' });
            expect(items).not.toContainEqual({ value: 'test/chat', label: 'Chat' });
        });
    });

    it('keeps legacy preferences unset', async () => {
        const other = `dashboard-legacy-${crypto.randomUUID()}`; otherWorkspaces.add(other);
        const db = getWorkspaceDb(other);
        await setKvByName('ai_settings', JSON.stringify({ version: 1, masterSystemPrompt: 'Legacy prompt' }), db);
        setActiveWorkspaceDb(other);
        await useAiSettings().ensureLoaded();
        await openPage();
        await show('context');
        expect(input().element.value).toBe('');
        expect(input().attributes('placeholder')).toBe('Use model limit');
    });

    it('reloads the active workspace and drops another workspace unsaved input/error', async () => {
        await useAiSettings().set({ maxContextTokens: 100_000 });
        await openPage(); await show('context'); await save('0');
        const other = `dashboard-other-${crypto.randomUUID()}`; otherWorkspaces.add(other);
        await setKvByName('ai_settings', JSON.stringify({ ...DEFAULT_AI_SETTINGS, maxContextTokens: 900_000 }), getWorkspaceDb(other));
        setActiveWorkspaceDb(other);
        await vi.waitFor(() => expect(input().element.value).toBe('900000'));
        expect(wrapper!.find('#ai-max-context-error').exists()).toBe(false);
        expect(await savedMaximum()).toBe(900_000);
    });

    it('reports an actual failed KV write and leaves the value editable for retry', async () => {
        await useAiSettings().set({ maxContextTokens: 100_000 });
        await openPage();
        await show('context');
        const failure = vi.spyOn(getDb().kv, 'put').mockRejectedValueOnce(new Error('Scripted preferences write failure'));
        await save('250000');
        await vi.waitFor(() => expect(wrapper!.get('#ai-max-context-error').text()).toMatch(/save|retry/i));
        expect(failure).toHaveBeenCalled();
        expect(input().element.value).toBe('250000');
        expect(await savedMaximum()).toBe(100_000);
        failure.mockRestore();
        await input().trigger('blur');
        await vi.waitFor(async () => expect(await savedMaximum()).toBe(250_000));
        expect(wrapper!.find('#ai-max-context-error').exists()).toBe(false);
    });

    it('does not show a stale save error after switching workspaces during persistence', async () => {
        await useAiSettings().set({ maxContextTokens: 100_000 });
        await openPage();
        await show('context');
        let release!: () => void; let entered!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const started = new Promise<void>((resolve) => { entered = resolve; });
        const hooks = useHooks();
        const hold: Parameters<typeof hooks.addFilter<'db.kv.upsertByName:filter:input'>>[1] = async (row) => {
            if (row.name === 'ai_settings' && typeof row.value === 'string' && row.value.includes('250000')) { entered(); await gate; }
            return row;
        };
        hooks.addFilter('db.kv.upsertByName:filter:input', hold);
        dispose = () => hooks.removeFilter('db.kv.upsertByName:filter:input', hold);
        const other = `dashboard-pending-${crypto.randomUUID()}`; otherWorkspaces.add(other);
        try {
            await setKvByName('ai_settings', JSON.stringify({ ...DEFAULT_AI_SETTINGS, maxContextTokens: 900_000 }), getWorkspaceDb(other));
            await save('250000'); await started;
            setActiveWorkspaceDb(other);
            await vi.waitFor(() => expect(input().element.value).toBe('900000'));
            release();
            await flushPromises();
            expect(wrapper!.get('#ai-context-status').text()).not.toContain('Saving');
            expect(wrapper!.find('#ai-max-context-error').exists()).toBe(false);
            expect(await savedMaximum()).toBe(900_000);
        } finally { release(); }
    });

    it('autosaves the master prompt after a pause without rewriting what is being typed', async () => {
        await openPage();
        await show('prompt');
        expect(prompt().attributes('maxlength')).toBe('4000');
        await prompt().setValue('  Be brief  ');
        expect(wrapper!.get('#ai-prompt-status').text()).toContain('Saving');
        expect(useAiSettings().settings.value.masterSystemPrompt).toBe('');
        await vi.waitFor(() => expect(wrapper!.get('#ai-prompt-status').text()).toContain('Saved'), { timeout: 3000 });
        expect(await savedPrompt()).toBe('Be brief');
        expect(prompt().element.value).toBe('  Be brief  ');
        await prompt().trigger('blur');
        expect(prompt().element.value).toBe('Be brief');
    });

    it('flushes the master prompt on blur and when the page closes', async () => {
        await openPage();
        await show('prompt');
        await prompt().setValue('first');
        await prompt().trigger('blur');
        await vi.waitFor(async () => expect(await savedPrompt()).toBe('first'));
        await prompt().setValue('second');
        wrapper!.unmount(); wrapper = undefined;
        await vi.waitFor(async () => expect(await savedPrompt()).toBe('second'));
    });

    it('saves a prompt typed just before going back to the list', async () => {
        await openPage();
        await show('prompt');
        await prompt().setValue('draft');
        await back();
        expect(wrapper!.find('#dashboard-ai-master-textarea').exists()).toBe(false);
        await vi.waitFor(async () => expect(await savedPrompt()).toBe('draft'), { timeout: 3000 });
        expect(wrapper!.get('#dashboard-ai-prompt-row').text()).toContain('Custom');
    });

    it('keeps the typed prompt when a save fails and saves it on retry', async () => {
        await openPage();
        await show('prompt');
        const failure = vi.spyOn(getDb().kv, 'put').mockRejectedValueOnce(new Error('Scripted preferences write failure'));
        await prompt().setValue('keep me');
        await prompt().trigger('blur');
        await vi.waitFor(() => expect(wrapper!.get('#ai-prompt-status').text()).toContain('Not saved'));
        expect(failure).toHaveBeenCalled();
        expect(prompt().element.value).toBe('keep me');
        expect(useAiSettings().settings.value.masterSystemPrompt).toBe('');
        failure.mockRestore();
        await wrapper!.get('#ai-prompt-status button').trigger('click');
        await vi.waitFor(async () => expect(await savedPrompt()).toBe('keep me'));
        await vi.waitFor(() => expect(wrapper!.get('#ai-prompt-status').text()).toContain('Saved'));
    });

    it('changes the fast model and Nitro routing through AI Settings and restores them on remount', async () => {
        await openPage();
        await show('fast');
        // The real control is disabled while workspace preferences load. Wait
        // for user interaction to be available before emitting a selection.
        await vi.waitFor(() => expect(wrapper!.get('#dashboard-title-model').attributes('disabled')).toBeUndefined());
        expect(wrapper!.getComponent<typeof FastSelect>('#dashboard-title-model').props('modelValue')).toBe('deepseek/deepseek-v4.1-flash');
        expect(wrapper!.getComponent<typeof FastSelect>('#dashboard-title-routing').props('modelValue')).toBe('nitro');
        expect(wrapper!.find('details').exists()).toBe(false);
        await vi.waitFor(() => expect(wrapper!.get('#dashboard-title-model').attributes('disabled')).toBeUndefined());
        wrapper!.getComponent<typeof FastSelect>('#dashboard-title-model').vm.$emit('update:modelValue', 'other/model');
        await vi.waitFor(async () => expect(JSON.parse((await getKvByName('ai_settings'))!.value!).titleGenerationModel).toBe('other/model:nitro'));
        wrapper!.unmount(); wrapper = undefined;
        await openPage();
        await show('fast');
        await vi.waitFor(() => expect(wrapper!.getComponent<typeof FastSelect>('#dashboard-title-model').props('modelValue')).toBe('other/model'));
        expect(wrapper!.getComponent<typeof FastSelect>('#dashboard-title-routing').props('modelValue')).toBe('nitro');
        await vi.waitFor(() => expect(wrapper!.get('#dashboard-title-routing').attributes('disabled')).toBeUndefined());
        wrapper!.getComponent<typeof FastSelect>('#dashboard-title-routing').vm.$emit('update:modelValue', 'floor');
        await vi.waitFor(async () => expect(JSON.parse((await getKvByName('ai_settings'))!.value!).titleGenerationModel).toBe('other/model:floor'));
    });

    it('saves a model default immediately and reports it', async () => {
        await openPage();
        await show('model');
        await wrapper!.get('#dashboard-ai-model-fixed-btn').trigger('click');
        await vi.waitFor(() => expect(wrapper!.get('#ai-model-status').text()).toContain('Saved'));
        expect(useAiSettings().settings.value.defaultModelMode).toBe('fixed');
        expect(wrapper!.get('#dashboard-ai-model-fixed-btn').attributes('aria-pressed')).toBe('true');
        await back();
        expect(wrapper!.get('#dashboard-ai-model-row').text()).toContain('Fixed model');
    });

    it('saves the default variant from its option list', async () => {
        await openPage();
        await show('variant');
        await wrapper!.get('#dashboard-ai-variant-nitro').trigger('click');
        await vi.waitFor(() => expect(useAiSettings().settings.value.defaultModelVariant).toBe('nitro'));
        expect(wrapper!.get('#dashboard-ai-variant-nitro').attributes('aria-pressed')).toBe('true');
        await back();
        expect(wrapper!.get('#dashboard-ai-variant-row').text()).toContain('Nitro');
    });
});
