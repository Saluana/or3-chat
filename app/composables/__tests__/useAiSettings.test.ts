import { describe, it, expect, beforeEach, vi } from 'vitest';

import { getDb, getWorkspaceGeneration, setActiveWorkspaceDb, evictWorkspaceDb, Or3DB } from '~/db/client';
import { readChatToolPreferences, chatToolPreferenceKey } from '~/utils/chat/tool-preferences';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { getKvByName, setKvByName } from '~/db/kv';
import { useHooks, setHookEngine } from '~/core/hooks/useHooks';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import Dexie from 'dexie';
import { afterEach } from 'vitest';

let workspace: string;
let dispose: (() => void) | undefined;

import {
    DEFAULT_AI_SETTINGS,
    sanitizeAiSettings,
    useAiSettings,
    type AiSettingsV1,
} from '../chat/useAiSettings';

describe('useAiSettings', () => {
    beforeEach(async () => {
        workspace = `settings-${crypto.randomUUID()}`;
        setHookEngine(createTypedHookEngine(createHookEngine()));
        await setActiveWorkspaceDb(workspace).open();
        vi.clearAllMocks();
    });

    afterEach(async () => {
        vi.unstubAllGlobals();
        dispose?.(); dispose = undefined;
        const name = getDb().name;
        setActiveWorkspaceDb(null);
        await useAiSettings().ensureLoaded();
        evictWorkspaceDb(workspace);
        await Dexie.delete(name);
        setHookEngine(null);
    });

    it('sanitizes invalid input and fills defaults (minimal schema)', () => {
        const dirty = {
            version: 999,
            masterSystemPrompt: 123,
            defaultModelMode: 'weird',
            fixedModelId: 42,
        };
        const s = sanitizeAiSettings(dirty);
        expect(s.version).toBe(1);
        expect(typeof s.masterSystemPrompt).toBe('string');
        expect(s.defaultModelMode).toBe('lastSelected');
        expect(s.fixedModelId).toBeNull();
    });

    it.each([
        ['127.0.0.1', true, true, true],
        ['127.0.0.1', true, false, false],
        ['127.0.0.1', false, true, false],
        ['chat.example.org', true, true, false],
    ] as const)('defaults Agents for %s with managed=%s and pipe=%s', async (hostname, managedLocal, pipe, enabled) => {
        vi.stubGlobal('location', { protocol: 'https:', hostname });
        vi.stubGlobal('__OR3_THIS_MAC__', { version: 1, showAgents: vi.fn(), managedLocal, openPipe: pipe ? vi.fn() : undefined });
        const api = useAiSettings();
        await api.ensureLoaded();
        expect(api.settings.value.experimentalAgents).toBe(enabled);
        await api.set({ masterSystemPrompt: 'unrelated' });
        expect(api.settings.value.experimentalAgents).toBe(enabled);
        const stored = JSON.parse((await getKvByName('ai_settings'))!.value!);
        expect(stored.experimentalAgents).not.toBe(true);
    });

    it.each([false, undefined])('keeps managed window settings across loads with a stored choice of %s', async experimentalAgents => {
        vi.stubGlobal('location', { protocol: 'https:', hostname: '127.0.0.1' });
        vi.stubGlobal('__OR3_THIS_MAC__', { version: 1, showAgents: vi.fn(), managedLocal: true, openPipe: vi.fn() });
        await setKvByName('ai_settings', JSON.stringify({ masterSystemPrompt: 'old', experimentalAgents }));
        setActiveWorkspaceDb(null);
        setActiveWorkspaceDb(workspace);
        const api = useAiSettings();
        await api.ensureLoaded();
        expect(api.settings.value.experimentalAgents).toBe(experimentalAgents ?? true);
        await api.set({ experimentalAgents: false });
        await api.set({ masterSystemPrompt: 'new' });
        setActiveWorkspaceDb(null);
        setActiveWorkspaceDb(workspace);
        await api.ensureLoaded();
        expect(api.settings.value.experimentalAgents).toBe(false);
    });

    it('starts explicitly defaulted media tools in new chats and keeps saved chats, template exclusions and grants independent', async () => {
        const registry = useToolRegistry();
        const name = 'paint_picture';
        const tool = registry.registerTool({ type: 'function', function: { name,
            description: 'Plugin fixture', parameters: { type: 'object', properties: {} } } },
            async () => 'ok', { defaultForNewChats: true, requiresChatOptIn: true, enabled: false });
        dispose = () => { tool.dispose(); };
        const db = getDb();
        const api = useAiSettings();
        await api.ensureLoaded();
        const draft = await readChatToolPreferences(db);
        const selected = (prefs: typeof draft) => registry.getEnabledDefinitions(
            { workspaceId: workspace, threadId: null }, prefs).some(t => t.function.name === name);
        expect(selected(draft)).toBe(true);
        expect(tool.enabled.value).toBe(false);
        await setKvByName(chatToolPreferenceKey('old'), JSON.stringify(draft), db);
        await setKvByName(chatToolPreferenceKey('legacy'), JSON.stringify({ enabled: true, tools: {} }), db);
        await setKvByName('template-tools', JSON.stringify([name]), db);
        expect(selected(await readChatToolPreferences(db))).toBe(false);
        await api.setToolDefaults({ [name]: true });
        expect(selected(await readChatToolPreferences(db))).toBe(true);
        await Promise.all([api.setToolDefaults({ [name]: false }),
            api.setToolDefaults({ example_other: false, or3_connector_grant_fake: true })]);
        await api.set({ masterSystemPrompt: 'unchanged choices' });
        const next = await readChatToolPreferences(db);
        expect(next.tools).toEqual({ [name]: false, example_other: false });
        expect(selected(await readChatToolPreferences(db, 'old'))).toBe(true);
        expect(selected(await readChatToolPreferences(db, 'legacy'))).toBe(false);
        await api.reset();
        expect((await readChatToolPreferences(db)).tools).toEqual({ [name]: false });
    });

    it('migrates missing keys to defaults', () => {
        const partial = { masterSystemPrompt: 'x' } as Partial<AiSettingsV1>;
        const s = sanitizeAiSettings(partial);
        for (const k of Object.keys(DEFAULT_AI_SETTINGS) as Array<
            keyof AiSettingsV1
        >) {
            expect(s[k]).not.toBeUndefined();
        }
    });

    it('defaults to Nitro and preserves complete title model IDs through durable reload', async () => {
        const settings = useAiSettings();
        await settings.ensureLoaded();
        expect(settings.settings.value.titleGenerationModel).toBe('deepseek/deepseek-v4.1-flash:nitro');
        await settings.set({ titleGenerationModel: 'other/model:nitro' });
        const row = await getKvByName('ai_settings');
        expect(sanitizeAiSettings(JSON.parse(row!.value!)).titleGenerationModel).toBe('other/model:nitro');
        expect(sanitizeAiSettings({ titleGenerationModel: 'other/model:online' }).titleGenerationModel).toBe('deepseek/deepseek-v4.1-flash:nitro');
    });

    // Migration must survive quota/write failure and a later retry. A settings
    // consumer also survives workspace navigation without calling the API again.
    it('retains legacy preferences until migration commits and retries a failed load', async () => {
        const key = 'or3.ai.settings.v1';
        const legacy = JSON.stringify({ masterSystemPrompt: 'Recovered legacy prompt' });
        localStorage.setItem(key, legacy);
        const put = vi.spyOn(getDb().kv, 'put').mockImplementation(() => { throw new Error('Synthetic disk failure'); });
        const api = useAiSettings();
        try {
            await api.ensureLoaded();
            expect(localStorage.getItem(key)).toBe(legacy);
            put.mockRestore();
            await api.ensureLoaded();
            expect(JSON.parse((await getKvByName('ai_settings'))!.value!).masterSystemPrompt).toBe('Recovered legacy prompt');
            expect(localStorage.getItem(key)).toBeNull();
        } finally { put.mockRestore(); localStorage.removeItem(key); }
    });

    it('refreshes an existing settings consumer when the active workspace changes', async () => {
        const api = useAiSettings(); await api.set({ masterSystemPrompt: 'Origin' });
        const otherId = `settings-navigation-${crypto.randomUUID()}`;
        const other = setActiveWorkspaceDb(otherId);
        try {
            await vi.waitFor(() => expect(api.settings.value.masterSystemPrompt).toBe(''));
            await api.ensureLoaded();
        } finally { setActiveWorkspaceDb(workspace); evictWorkspaceDb(otherId); await Dexie.delete(other.name); }
    });

    it('keeps unsaved defaults stable on retry and picks up tool overrides arriving through sync', async () => {
        const api = useAiSettings();
        await api.ensureLoaded();
        const defaults = api.settings.value;
        await api.ensureLoaded();
        expect(api.settings.value).toBe(defaults);
        await setKvByName('ai_settings', JSON.stringify({
            ...DEFAULT_AI_SETTINGS, defaultToolOverrides: { example: false },
        }));
        await api.ensureLoaded();
        expect(api.settings.value.defaultToolOverrides).toEqual({ example: false });
        expect(defaults.defaultToolOverrides).toEqual({});
    });

    it('persists and loads settings', async () => {
        const { set, load, settings, ensureLoaded } = useAiSettings();
        await ensureLoaded();
        await set({
            masterSystemPrompt: 'hello',
            defaultModelMode: 'fixed',
            fixedModelId: 'm1',
        });
        const loaded = load();
        expect(loaded.masterSystemPrompt).toBe('hello');
        expect(loaded.defaultModelMode).toBe('fixed');
        expect(loaded.fixedModelId).toBe('m1');
        // Also verify via the reactive settings
        expect(settings.value.masterSystemPrompt).toBe('hello');
    });

    it('keeps the context maximum optional and preserves valid large preferences through KV/reset', async () => {
        const api = useAiSettings();
        await api.ensureLoaded();
        expect(api.load()).toMatchObject({ maxContextTokens: null });
        await api.set({ maxContextTokens: 2_000_000 });
        expect(JSON.parse((await getKvByName('ai_settings'))!.value!)).toMatchObject({ maxContextTokens: 2_000_000 });
        for (const invalid of [0, -1, 1.5, Infinity, NaN]) {
            await expect(api.set({ maxContextTokens: invalid })).rejects.toThrow(/positive.*integer/i);
            expect(api.load()).toMatchObject({ maxContextTokens: 2_000_000 });
        }
        await api.reset();
        expect(JSON.parse((await getKvByName('ai_settings'))!.value!)).toMatchObject({ maxContextTokens: null });
        expect(sanitizeAiSettings({ version: 1 })).toMatchObject({ maxContextTokens: null });
    });

    it('persists automatic compaction thresholds and rejects values outside the percentage steps', async () => {
        const api = useAiSettings();
        await api.ensureLoaded();
        expect(api.load().autoCompactThresholdPercent).toBe(80);
        for (const value of [10, 50, 80, 100]) {
            await api.set({ autoCompactThresholdPercent: value });
            expect(JSON.parse((await getKvByName('ai_settings'))!.value!).autoCompactThresholdPercent).toBe(value);
        }
        for (const value of [0, -10, 15, 110, Infinity, NaN]) {
            await expect(api.set({ autoCompactThresholdPercent: value })).rejects.toThrow(/10.*100.*10/i);
            expect(api.load().autoCompactThresholdPercent).toBe(100);
        }
        for (const value of [undefined, '70', 0, 15, 110, Infinity, NaN]) {
            expect(sanitizeAiSettings({ autoCompactThresholdPercent: value }).autoCompactThresholdPercent).toBe(80);
        }
        await api.set({ autoCompactContext: false });
        expect(api.load().autoCompactThresholdPercent).toBe(100);
        await api.reset();
        expect(api.load().autoCompactThresholdPercent).toBe(80);
    });

    it('rejects a stale preference write when workspace changes during its load', async () => {
        const dbA = getDb();
        await setKvByName('ai_settings', JSON.stringify({ ...DEFAULT_AI_SETTINGS, masterSystemPrompt: 'A', maxContextTokens: 1_000_000 }), dbA);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let entered!: () => void;
        const pending = new Promise<void>((resolve) => { entered = resolve; });
        const hooks = useHooks();
        const hold: Parameters<typeof hooks.addFilter<'db.kv.getByName:filter:output'>>[1] = async (row) => {
            if (row?.value?.includes('"masterSystemPrompt":"A"')) { entered(); await gate; }
            return row;
        };
        hooks.addFilter('db.kv.getByName:filter:output', hold);
        dispose = () => hooks.removeFilter('db.kv.getByName:filter:output', hold);
        const api = useAiSettings();
        const staleSet = api.set({ masterSystemPrompt: 'Must stay in A' });
        const staleOutcome = staleSet.then(() => null, (error: unknown) => error);
        await pending;
        const otherId = `settings-other-${crypto.randomUUID()}`;
        const dbB = setActiveWorkspaceDb(otherId);
        try {
            await setKvByName('ai_settings', JSON.stringify({ ...DEFAULT_AI_SETTINGS, masterSystemPrompt: 'B', maxContextTokens: 64_000 }), dbB);
            await api.ensureLoaded();
            release();
            expect(await staleOutcome).toBeInstanceOf(Error);
            expect(api.load()).toMatchObject({ masterSystemPrompt: 'B', maxContextTokens: 64_000 });
            expect(JSON.parse((await getKvByName('ai_settings', dbB))!.value!)).toMatchObject({ masterSystemPrompt: 'B' });
            dispose(); dispose = undefined;
            expect(JSON.parse((await getKvByName('ai_settings', dbA))!.value!)).toMatchObject({ masterSystemPrompt: 'A' });
        } finally { release(); setActiveWorkspaceDb(workspace); evictWorkspaceDb(otherId); await Dexie.delete(dbB.name); }
    });

    it('keeps different-field concurrent saves and resumes the queue after a failed save', async () => {
        const api = useAiSettings();
        await api.ensureLoaded();
        await api.set({ masterSystemPrompt: 'initial', maxContextTokens: 100_000 });
        const hooks = useHooks();
        let entered!: () => void; let release!: () => void;
        const pending = new Promise<void>((resolve) => { entered = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const hold: Parameters<typeof hooks.addFilter<'db.kv.upsertByName:filter:input'>>[1] = async (row) => {
            if (typeof row.value === 'string' && row.value.includes('"masterSystemPrompt":"first"')) { entered(); await gate; }
            return row;
        };
        hooks.addFilter('db.kv.upsertByName:filter:input', hold);
        dispose = () => hooks.removeFilter('db.kv.upsertByName:filter:input', hold);
        const first = api.set({ masterSystemPrompt: 'first' });
        await pending;
        const second = api.set({ maxContextTokens: 2_000_000 });
        release();
        await Promise.all([first, second]);
        expect(api.load()).toMatchObject({ masterSystemPrompt: 'first', maxContextTokens: 2_000_000 });
        expect(JSON.parse((await getKvByName('ai_settings'))!.value!)).toMatchObject({ masterSystemPrompt: 'first', maxContextTokens: 2_000_000 });
        dispose(); dispose = undefined;
        const failedPut = vi.spyOn(getDb().kv, 'put').mockImplementationOnce(() => {
            throw new Error('Injected preference save failure');
        });
        const failed = api.set({ masterSystemPrompt: 'failed' }).then(() => null, (error: unknown) => error);
        const following = api.set({ defaultModelVariant: 'nitro' });
        const [failure] = await Promise.all([failed, following]);
        failedPut.mockRestore();
        expect(failure).toBeInstanceOf(Error);
        expect(api.load()).toMatchObject({ masterSystemPrompt: 'first', defaultModelVariant: 'nitro', maxContextTokens: 2_000_000 });
        expect(JSON.parse((await getKvByName('ai_settings'))!.value!)).toMatchObject({ masterSystemPrompt: 'first', defaultModelVariant: 'nitro' });
    });

    it.each(['set', 'reset'] as const)('rejects an old %s after A→B→A while preserving a newer A preference', async (mode) => {
        const api = useAiSettings();
        await api.ensureLoaded();
        await api.set({ masterSystemPrompt: 'initial A', maxContextTokens: 1_000_000 });
        const dbA = getDb();
        let entered!: () => void; let release!: () => void; let held = false;
        const pending = new Promise<void>((resolve) => { entered = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const hooks = useHooks();
        const hold: Parameters<typeof hooks.addFilter<'db.kv.upsertByName:filter:input'>>[1] = async (row) => {
            if (!held) { held = true; entered(); await gate; }
            return row;
        };
        hooks.addFilter('db.kv.upsertByName:filter:input', hold);
        dispose = () => hooks.removeFilter('db.kv.upsertByName:filter:input', hold);
        const stale = (mode === 'set' ? api.set({ masterSystemPrompt: 'stale A' }) : api.reset())
            .then(() => null, (error: unknown) => error);
        await pending;
        const otherId = `settings-other-${crypto.randomUUID()}`;
        const dbB = setActiveWorkspaceDb(otherId);
        try {
            await api.ensureLoaded();
            await api.set({ masterSystemPrompt: 'B', maxContextTokens: 64_000 });
            expect(setActiveWorkspaceDb(workspace)).toBe(dbA);
            await api.ensureLoaded();
            await api.set({ masterSystemPrompt: 'new A', maxContextTokens: 2_000_000 });
            release();
            expect(await stale).toBeInstanceOf(Error);
            expect(api.load()).toMatchObject({ masterSystemPrompt: 'new A', maxContextTokens: 2_000_000 });
            expect(JSON.parse((await getKvByName('ai_settings', dbA))!.value!)).toMatchObject({ masterSystemPrompt: 'new A', maxContextTokens: 2_000_000 });
            expect(JSON.parse((await getKvByName('ai_settings', dbB))!.value!)).toMatchObject({ masterSystemPrompt: 'B', maxContextTokens: 64_000 });
        } finally { release(); setActiveWorkspaceDb(workspace); evictWorkspaceDb(otherId); await Dexie.delete(dbB.name); }
    });

    it('refuses to overwrite a separate handle preference changed while its save hook was delayed', async () => {
        const api = useAiSettings();
        await api.ensureLoaded();
        await api.set({ masterSystemPrompt: 'initial', maxContextTokens: 100_000 });
        const externalDb = new Or3DB(getDb().name);
        await externalDb.open();
        let entered!: () => void; let release!: () => void;
        const pending = new Promise<void>((resolve) => { entered = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const hooks = useHooks();
        const hold: Parameters<typeof hooks.addFilter<'db.kv.upsertByName:filter:input'>>[1] = async (row) => {
            if (typeof row.value === 'string' && row.value.includes('"masterSystemPrompt":"delayed"')) { entered(); await gate; }
            return row;
        };
        hooks.addFilter('db.kv.upsertByName:filter:input', hold);
        dispose = () => hooks.removeFilter('db.kv.upsertByName:filter:input', hold);
        const delayed = api.set({ masterSystemPrompt: 'delayed' }).then(() => null, (error: unknown) => error);
        try {
            await pending;
            await setKvByName('ai_settings', JSON.stringify({ ...DEFAULT_AI_SETTINGS, masterSystemPrompt: 'other tab', maxContextTokens: 2_000_000 }), externalDb);
            release();
            expect(await delayed).toBeInstanceOf(Error);
            expect(JSON.parse((await getKvByName('ai_settings', externalDb))!.value!)).toMatchObject({ masterSystemPrompt: 'other tab', maxContextTokens: 2_000_000 });
            await api.set({ defaultModelVariant: 'nitro' });
            expect(api.load()).toMatchObject({ masterSystemPrompt: 'other tab', maxContextTokens: 2_000_000, defaultModelVariant: 'nitro' });
        } finally { release(); externalDb.close(); }
    });

    // Capture risks: using defaults before the actual KV read settles, later
    // settings changing an admitted scalar, A→B→A reusing a database handle,
    // and a failed read silently removing the user's chosen constraint.
    it('captures the durable maximum once without changing with later settings', async () => {
        await setKvByName('ai_settings', JSON.stringify({ ...DEFAULT_AI_SETTINGS, maxContextTokens: 100_000 }));
        const api = useAiSettings();
        const origin = { db: getDb(), workspaceGeneration: getWorkspaceGeneration() };
        const captured = await api.captureContextPreference();
        expect(captured.db).toBe(origin.db);
        expect(captured.workspaceGeneration).toBe(origin.workspaceGeneration);
        expect(captured.maxContextTokens).toBe(100_000);
        expect(Object.isFrozen(captured)).toBe(true);
        await api.set({ maxContextTokens: 2_000_000 });
        expect(captured.maxContextTokens).toBe(100_000);
        expect((await api.captureContextPreference()).maxContextTokens).toBe(2_000_000);
    });

    it('awaits the real maximum read before returning a capture', async () => {
        await setKvByName('ai_settings', JSON.stringify({ ...DEFAULT_AI_SETTINGS, maxContextTokens: 125_000 }));
        let entered!: () => void; let release!: () => void;
        const pending = new Promise<void>((resolve) => { entered = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const hooks = useHooks();
        const hold: Parameters<typeof hooks.addFilter<'db.kv.getByName:filter:output'>>[1] = async (row) => {
            if (row?.value?.includes('125000')) { entered(); await gate; }
            return row;
        };
        hooks.addFilter('db.kv.getByName:filter:output', hold);
        dispose = () => hooks.removeFilter('db.kv.getByName:filter:output', hold);
        try {
            const api = useAiSettings();
            let settled = false;
            const capturing = api.captureContextPreference().then((value) => { settled = true; return value; });
            await pending;
            expect(settled).toBe(false);
            release();
            expect((await capturing).maxContextTokens).toBe(125_000);
        } finally { release(); }
    });

    it('captures the current durable preference after a separate handle updates it', async () => {
        const api = useAiSettings();
        await api.ensureLoaded();
        await api.set({ maxContextTokens: 100_000 });
        const otherHandle = new Or3DB(getDb().name);
        await otherHandle.open();
        try {
            await setKvByName('ai_settings', JSON.stringify({ ...DEFAULT_AI_SETTINGS, maxContextTokens: 250_000 }), otherHandle);
            const captured = await api.captureContextPreference();
            expect(captured.db).toBe(getDb());
            expect(captured.maxContextTokens).toBe(250_000);
        } finally { otherHandle.close(); }
    });

    it('rejects a delayed capture after A→B→A and captures the new A generation', async () => {
        const dbA = getDb();
        await setKvByName('ai_settings', JSON.stringify({ ...DEFAULT_AI_SETTINGS, maxContextTokens: 150_000 }), dbA);
        const generationA = getWorkspaceGeneration();
        let entered!: () => void; let release!: () => void; let held = false;
        const pending = new Promise<void>((resolve) => { entered = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const hooks = useHooks();
        const hold: Parameters<typeof hooks.addFilter<'db.kv.getByName:filter:output'>>[1] = async (row) => {
            if (!held && row?.value?.includes('150000')) { held = true; entered(); await gate; }
            return row;
        };
        hooks.addFilter('db.kv.getByName:filter:output', hold);
        dispose = () => hooks.removeFilter('db.kv.getByName:filter:output', hold);
        const otherId = `settings-capture-${crypto.randomUUID()}`;
        let dbB: Or3DB | undefined;
        try {
            const api = useAiSettings();
            const oldCapture = api.captureContextPreference().then(() => null, (error: unknown) => error);
            await pending;
            dbB = setActiveWorkspaceDb(otherId);
            await setKvByName('ai_settings', JSON.stringify({ ...DEFAULT_AI_SETTINGS, maxContextTokens: 64_000 }), dbB);
            expect((await api.captureContextPreference()).maxContextTokens).toBe(64_000);
            expect(setActiveWorkspaceDb(workspace)).toBe(dbA);
            await api.set({ maxContextTokens: 900_000 });
            const newCapture = await api.captureContextPreference();
            expect(newCapture.db).toBe(dbA);
            expect(newCapture.maxContextTokens).toBe(900_000);
            expect(newCapture.workspaceGeneration).not.toBe(generationA);
            release();
            expect(await oldCapture).toBeInstanceOf(Error);
            expect(newCapture.maxContextTokens).toBe(900_000);
        } finally {
            release(); setActiveWorkspaceDb(workspace);
            if (dbB) { evictWorkspaceDb(otherId); await Dexie.delete(dbB.name); }
        }
    });

    it('refuses a maximum capture after a failed read and allows an explicit retry', async () => {
        await setKvByName('ai_settings', JSON.stringify({ ...DEFAULT_AI_SETTINGS, maxContextTokens: 175_000 }));
        const api = useAiSettings();
        await api.ensureLoaded();
        // Hook exceptions deliberately fall back to the original row. Inject
        // an actual DB transaction failure at the strict persisted-read owner.
        const readFailure = vi.spyOn(getDb(), 'transaction').mockImplementationOnce(() => {
            throw new Error('Injected maximum read failure');
        });
        try {
            await expect(api.captureContextPreference()).rejects.toThrow(/read|unavailable/i);
            expect(readFailure).toHaveBeenCalledOnce();
        } finally { readFailure.mockRestore(); }
        expect((await api.captureContextPreference()).maxContextTokens).toBe(175_000);
    });

});
