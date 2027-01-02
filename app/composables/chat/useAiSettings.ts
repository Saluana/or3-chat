import { ToolRoundLimitSchema } from '~~/shared/chat/chat-limits';
import { DEFAULT_FAST_MODEL, FastModelSchema } from '~~/shared/ai/fast-model';
import { DEFAULT_OPENROUTER_DECISION_MODEL, OpenRouterDecisionModelSchema } from '~~/shared/ai/decision-model';
/**
 * @module composables/chat/useAiSettings
 *
 * **Purpose**
 * Manages AI-related settings (master system prompt, model defaults) with persistence
 * to Dexie KV store. Provides migration from legacy localStorage. Settings are shared
 * globally across all components via singleton pattern.
 *
 * **Responsibilities**
 * - Load and persist AI settings to KV store (key: `ai_settings`)
 * - Migrate from legacy localStorage on first access
 * - Provide reactive state for master system prompt and model defaults
 * - Sanitize and validate settings on load/save
 * - Support both "last selected" and "fixed" model modes
 *
 * **Non-responsibilities**
 * - Does NOT apply settings to chat messages (see useAi.ts)
 * - Does NOT manage model catalog (see useModelStore.ts)
 * - Does NOT validate model IDs exist (caller should check)
 * - Does NOT emit hooks (settings are directly reactive)
 *
 * **Singleton State Pattern**
 * - Module-scoped ref (`_settings`) ensures all callers share state
 * - Lazy-loaded once on first access via `ensureLoaded()`
 * - Settings persist across component mount/unmount (session lifetime)
 * - Persisted to KV store (survives page reload)
 *
 * **Settings Schema (V1)**
 * - `masterSystemPrompt`: Global system prompt prepended to all chats
 * - `defaultModelMode`: "lastSelected" (use last chosen model) or "fixed" (always use fixedModelId)
 * - `fixedModelId`: Model ID to use when defaultModelMode is "fixed"
 * - `defaultModelVariant`: Default OpenRouter routing variant for new chats
 * - `defaultToolsEnabled` and `defaultConnectorsEnabled`: Enable plugins and ready connectors in new chats by default
 *
 * **Migration**
 * - On first load, checks localStorage for legacy key (`or3.ai.settings.v1`)
 * - Migrates to KV store and clears localStorage (one-time)
 * - Falls back to defaults if migration fails or no legacy data exists
 *
 * **Error Handling**
 * - Load errors from KV store are logged and fall back to defaults
 * - Save errors propagate to caller (should be caught and handled)
 * - Sanitization ensures settings are always valid (no runtime errors)
 *
 * **Lifecycle**
 * - First call triggers lazy load from KV (async, deduped via `_loadPromise`)
 * - `updateSettings(partial)` merges changes and persists to KV
 * - `resetSettings()` reverts to defaults and persists
 */

/**
 * AI Settings Composable
 * 
 * Stores AI-related settings (master prompt, model defaults) in KV for sync.
 * Includes migration from legacy localStorage storage.
 */
import { ref, computed, toRaw } from 'vue';
import { findThisMac } from '../../../packages/agent-link/src/providers/this-mac/device';
import { DEFAULT_CHAT_TOOL_PREFERENCES, sanitizeToolOverrides } from '~/utils/chat/tool-preferences';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb, type Or3DB } from '~/db/client';
import { setKvByName, getKvRecordByName } from '~/db/kv';
import {
    DEFAULT_MODEL_VARIANT,
    sanitizeModelVariant,
    type OpenRouterModelVariant,
} from '~~/shared/openrouter/model-variants';

// Settings schema
export interface AiSettingsV1 {
    version: 1;
    /** The fast model for titles, editor autocomplete and project memory; named for its original use. */
    titleGenerationModel: string;
    decisionModel: string;
    masterSystemPrompt: string;
    defaultModelMode: 'lastSelected' | 'fixed';
    fixedModelId: string | null;
    defaultModelVariant: OpenRouterModelVariant;
    /** Null means the full advertised model capacity; values remain independent of model selection. */
    maxContextTokens: number | null;
    maxToolRounds: number | null;
    defaultToolsEnabled: boolean;
    defaultToolOverrides: Record<string, boolean>;
    defaultConnectorsEnabled: boolean;
    experimentalToolRouting: boolean;
    experimentalPromptSelection: boolean;
    /** Personal opt-in for Agents. Never authorizes a computer by itself. */
    experimentalAgents: boolean;
    autoCompactContext: boolean;
    /** Estimated context usage that triggers automatic compaction, in 10% steps. */
    autoCompactThresholdPercent: number;
}

/** A request-scoped scalar snapshot; the DB handle identifies its captured origin. */
export interface CapturedContextPreference {
    readonly db: Or3DB;
    readonly workspaceGeneration: number;
    readonly maxContextTokens: number | null;
    readonly maxToolRounds: number | null;
    readonly experimentalToolRouting: boolean;
    readonly experimentalPromptSelection: boolean;
    readonly decisionModel: string;
    readonly fastModel: string;
}

const AI_SETTINGS_KV_KEY = 'ai_settings';
/** @deprecated Use KV storage via AI_SETTINGS_KV_KEY instead */
export const LEGACY_STORAGE_KEY = 'or3.ai.settings.v1';
/** @deprecated Use AI_SETTINGS_KV_KEY instead */
export const AI_SETTINGS_STORAGE_KEY = LEGACY_STORAGE_KEY;

export const DEFAULT_AI_SETTINGS: AiSettingsV1 = {
    version: 1,
    titleGenerationModel: DEFAULT_FAST_MODEL,
    decisionModel: DEFAULT_OPENROUTER_DECISION_MODEL,
    masterSystemPrompt: '',
    defaultModelMode: 'lastSelected',
    fixedModelId: null,
    defaultModelVariant: DEFAULT_MODEL_VARIANT,
    maxContextTokens: null,
    maxToolRounds: null,
    defaultToolsEnabled: DEFAULT_CHAT_TOOL_PREFERENCES.enabled,
    defaultToolOverrides: {},
    defaultConnectorsEnabled: DEFAULT_CHAT_TOOL_PREFERENCES.connectorsEnabled,
    experimentalToolRouting: true,
    experimentalPromptSelection: false,
    experimentalAgents: false,
    autoCompactContext: false,
    autoCompactThresholdPercent: 80,
};

// Module-level singleton state
const _settings = ref<AiSettingsV1>({ ...DEFAULT_AI_SETTINGS });
const loadState = ref<'pending' | 'ready' | 'failed'>('pending');
let _loaded = false;
let _loadPromise: Promise<void> | null = null;
let _loadGeneration = 0;
let _loadedDb: Or3DB | null = null;
let _loadedWorkspaceGeneration = -1;
const mutationTails = new Map<number, Promise<void>>();

function isObj(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function coerceStringOrNull(v: unknown): string | null {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    return null;
}

function isAutoCompactThreshold(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 10 && value <= 100 && value % 10 === 0;
}

export function sanitizeAiSettings(
    input: unknown,
    defaults: AiSettingsV1 = DEFAULT_AI_SETTINGS
): AiSettingsV1 {
    const inObj = isObj(input) ? input : ({} as Record<string, unknown>);
    const masterSystemPrompt =
        typeof inObj.masterSystemPrompt === 'string'
            ? inObj.masterSystemPrompt
            : defaults.masterSystemPrompt;
    const defaultModelMode: 'lastSelected' | 'fixed' =
        inObj.defaultModelMode === 'fixed' ? 'fixed' : 'lastSelected';
    const fixedModelId =
        defaultModelMode === 'fixed'
            ? coerceStringOrNull(inObj.fixedModelId)
            : null;

    const toolRounds = ToolRoundLimitSchema.safeParse(inObj.maxToolRounds);
    return {
        version: 1,
        titleGenerationModel: FastModelSchema.safeParse(inObj.titleGenerationModel).data ?? defaults.titleGenerationModel,
        decisionModel: OpenRouterDecisionModelSchema.safeParse(inObj.decisionModel).data ?? defaults.decisionModel,
        masterSystemPrompt,
        defaultModelMode,
        fixedModelId: fixedModelId ?? defaults.fixedModelId,
        maxContextTokens: typeof inObj.maxContextTokens === 'number' && Number.isSafeInteger(inObj.maxContextTokens) && inObj.maxContextTokens > 0
            ? inObj.maxContextTokens : null,
        maxToolRounds: toolRounds.success ? toolRounds.data : defaults.maxToolRounds,
        autoCompactThresholdPercent: isAutoCompactThreshold(inObj.autoCompactThresholdPercent)
            ? inObj.autoCompactThresholdPercent : defaults.autoCompactThresholdPercent,
        defaultToolOverrides: sanitizeToolOverrides(inObj.defaultToolOverrides),
        defaultToolsEnabled: typeof inObj.defaultToolsEnabled === 'boolean' ? inObj.defaultToolsEnabled : defaults.defaultToolsEnabled,
        defaultConnectorsEnabled: typeof inObj.defaultConnectorsEnabled === 'boolean'
            ? inObj.defaultConnectorsEnabled : defaults.defaultConnectorsEnabled,
        experimentalToolRouting: typeof inObj.experimentalToolRouting === 'boolean'
            ? inObj.experimentalToolRouting : defaults.experimentalToolRouting,
        experimentalPromptSelection: typeof inObj.experimentalPromptSelection === 'boolean'
            ? inObj.experimentalPromptSelection : defaults.experimentalPromptSelection,
        experimentalAgents: typeof inObj.experimentalAgents === 'boolean'
            ? inObj.experimentalAgents : defaults.experimentalAgents,
        autoCompactContext: typeof inObj.autoCompactContext === 'boolean' ? inObj.autoCompactContext : defaults.autoCompactContext,
        defaultModelVariant: sanitizeModelVariant(
            inObj.defaultModelVariant,
            defaults.defaultModelVariant
        ),
    };
}

// Leave the choice unset in sync. Otherwise editing an unrelated preference
// in a browser writes its own default (off) into the Mac's workspace.
function usesAgentDefault(input: unknown) {
    return input === undefined || (isObj(input) && !('experimentalAgents' in input));
}

function forWindow(settings: AiSettingsV1, useDefault: boolean): AiSettingsV1 {
    if (!useDefault || typeof window === 'undefined' || location.protocol !== 'https:' || location.hostname !== '127.0.0.1') return settings;
    const mac = findThisMac(window);
    return mac?.managedLocal === true && typeof mac.openPipe === 'function'
        ? { ...settings, experimentalAgents: true } : settings;
}

let stopWorkspace: (() => void) | undefined;
function ensureWorkspaceListener() {
    if (typeof window === 'undefined' || stopWorkspace) return;
    stopWorkspace = subscribeActiveWorkspaceDb(() => { void loadSettings(); });
}
if (import.meta.hot) import.meta.hot.dispose(() => { stopWorkspace?.(); _loadGeneration++; });

/**
 * Load settings from KV, with localStorage migration fallback
 */
async function loadSettings(): Promise<void> {
    ensureWorkspaceListener();
    const targetDb = getDb();
    const workspaceGeneration = getWorkspaceGeneration();
    const sameOrigin = _loadedDb === targetDb && _loadedWorkspaceGeneration === workspaceGeneration;
    if (sameOrigin && _loaded) return;
    if (sameOrigin && _loadPromise) return _loadPromise;
    const generation = ++_loadGeneration;
    _loadedDb = targetDb;
    _loadedWorkspaceGeneration = workspaceGeneration;
    _loaded = false;
    // A missing row is retryable. Keep an already usable editor focused
    // while a first write checks again for a synced preference.
    if (!sameOrigin || loadState.value !== 'ready') loadState.value = 'pending';
    if (!sameOrigin) _settings.value = { ...DEFAULT_AI_SETTINGS };
    const current = () => generation === _loadGeneration && getDb() === targetDb && getWorkspaceGeneration() === workspaceGeneration;
    _loadPromise = (async () => {
        try {
            const { row: kvRecord } = await getKvRecordByName(AI_SETTINGS_KV_KEY, targetDb);
            if (!current()) return;
            let raw: unknown = kvRecord?.value ? JSON.parse(kvRecord.value) : undefined;
            let next = raw === undefined ? null : sanitizeAiSettings(raw);
            if (!next) {
                const legacy = typeof localStorage === 'undefined' ? null : localStorage.getItem(LEGACY_STORAGE_KEY);
                if (legacy) {
                    try {
                        raw = JSON.parse(legacy) as unknown;
                        next = sanitizeAiSettings(raw);
                    }
                    catch { /* Invalid legacy data cannot supply preferences. */ }
                    if (next) {
                        const stored = usesAgentDefault(raw) ? { ...next, experimentalAgents: undefined } : next;
                        await setKvByName(AI_SETTINGS_KV_KEY, JSON.stringify(stored), targetDb, { isValid: current, ifClock: null });
                        // Keep the only durable copy on write failure, navigation,
                        // or when another tab changed the legacy value meanwhile.
                        if (current() && localStorage.getItem(LEGACY_STORAGE_KEY) === legacy) localStorage.removeItem(LEGACY_STORAGE_KEY);
                    }
                }
            }
            if (!current()) return;
            const loaded = forWindow(next ?? DEFAULT_AI_SETTINGS, usesAgentDefault(raw));
            // Missing-row retries must not invalidate context preview when the
            // effective preferences are unchanged (otherwise it reloads forever).
            // Compare the nested tool overrides against their raw default, not Vue's proxy.
            const previous = toRaw(_settings.value);
            if (Object.entries(loaded).some(([key, value]) => previous[key as keyof AiSettingsV1] !== value)) {
                _settings.value = { ...loaded };
            }
            // A missing row can arrive through sync after workspace activation.
            // Leave it retryable on the next explicit settings preparation.
            _loaded = next !== null;
            loadState.value = 'ready';
        } catch (error) {
            if (!current()) return;
            loadState.value = 'failed';
            console.error('[useAiSettings] Failed to load settings:', error);
            _loaded = false;
        } finally {
            if (generation === _loadGeneration) _loadPromise = null;
        }
    })();
    return _loadPromise;
}

function assertSettingsOrigin(targetDb: Or3DB, generation: number, operation = 'saved'): void {
    if (getDb() !== targetDb || getWorkspaceGeneration() !== generation || _loadedDb !== targetDb
        || _loadedWorkspaceGeneration !== generation) {
        throw new Error(`Workspace changed before AI settings could be ${operation}.`);
    }
}

async function captureContextPreference(): Promise<CapturedContextPreference> {
    const db = getDb();
    const workspaceGeneration = getWorkspaceGeneration();
    await loadSettings();
    assertSettingsOrigin(db, workspaceGeneration, 'captured');
    let current: AiSettingsV1;
    try {
        // Use the existing strict read owner. getKvByName's UI fallback cannot
        // distinguish a missing preference from a failed read, and an in-memory
        // settings value can lag a write from another tab or sync handle.
        const { row } = await getKvRecordByName(AI_SETTINGS_KV_KEY, db);
        current = row?.value ? sanitizeAiSettings(JSON.parse(row.value) as unknown) : DEFAULT_AI_SETTINGS;
    } catch (error) {
        throw new Error('Maximum context preference could not be read. Retry settings.', { cause: error });
    }
    assertSettingsOrigin(db, workspaceGeneration, 'captured');
    return Object.freeze({ db, workspaceGeneration, maxContextTokens: current.maxContextTokens,
        maxToolRounds: current.maxToolRounds, experimentalToolRouting: current.experimentalToolRouting, decisionModel: current.decisionModel,
        experimentalPromptSelection: current.experimentalPromptSelection, fastModel: current.titleGenerationModel });
}

/** Serialize calls within a navigation origin; a new workspace generation never waits on an old hook. */
function persistSettings(patch: Partial<AiSettingsV1> | null, toolChanges?: Record<string, boolean>): Promise<void> {
    const targetDb = getDb();
    const generation = getWorkspaceGeneration();
    const current = () => getDb() === targetDb && getWorkspaceGeneration() === generation
        && _loadedDb === targetDb && _loadedWorkspaceGeneration === generation;
    const predecessor = mutationTails.get(generation);
    const operation = (predecessor ?? Promise.resolve()).catch(() => undefined).then(async () => {
        if (getDb() !== targetDb || getWorkspaceGeneration() !== generation) {
            throw new Error('Workspace changed before AI settings could be saved.');
        }
        await loadSettings();
        assertSettingsOrigin(targetDb, generation);
        // Merge from the current durable row. CAS also refuses a separate tab's write
        // arriving during the hooks, rather than silently overwriting its preferences.
        const { row: existing } = await getKvRecordByName(AI_SETTINGS_KV_KEY, targetDb);
        assertSettingsOrigin(targetDb, generation);
        let base = { ...DEFAULT_AI_SETTINGS };
        let raw: unknown;
        if (existing?.value) {
            try {
                raw = JSON.parse(existing.value) as unknown;
                base = sanitizeAiSettings(raw);
            }
            catch { /* A new explicit save can repair a malformed preferences row. */ }
        }
        const next = patch === null ? { ...DEFAULT_AI_SETTINGS } : sanitizeAiSettings({ ...base, ...patch });
        if (toolChanges) next.defaultToolOverrides = { ...base.defaultToolOverrides, ...sanitizeToolOverrides(toolChanges) };
        const useDefault = patch?.experimentalAgents === undefined && usesAgentDefault(patch === null ? undefined : raw);
        const stored = useDefault ? { ...next, experimentalAgents: undefined } : next;
        await setKvByName(AI_SETTINGS_KV_KEY, JSON.stringify(stored), targetDb,
            { isValid: current, ifClock: existing?.clock ?? null });
        assertSettingsOrigin(targetDb, generation);
        _settings.value = forWindow(next, useDefault);
        _loaded = true;
        loadState.value = 'ready';
    });
    mutationTails.set(generation, operation);
    const clean = () => { if (mutationTails.get(generation) === operation) mutationTails.delete(generation); };
    void operation.then(clean, clean);
    return operation;
}

/** Public composable API */
export function useAiSettings() {
    // Trigger load on first use (client-side only)
    if (import.meta.client) {
        void loadSettings();
    }

    const settings = computed(() => _settings.value);

    async function set(patch: Partial<AiSettingsV1>) {
        if (patch.maxContextTokens !== undefined && patch.maxContextTokens !== null &&
            (!Number.isSafeInteger(patch.maxContextTokens) || patch.maxContextTokens <= 0)) {
            throw new Error('Maximum context must be a positive safe integer or Use model limit.');
        }
        if (patch.autoCompactThresholdPercent !== undefined && !isAutoCompactThreshold(patch.autoCompactThresholdPercent)) {
            throw new Error('Automatic compaction threshold must be from 10 to 100 in steps of 10 percent.');
        }
        await persistSettings({ ...patch });
    }

    async function reset() {
        await persistSettings(null);
    }

    function load(): AiSettingsV1 {
        return _settings.value;
    }

    return {
        settings,
        set,
        setToolDefaults: (changes: Record<string, boolean>) => persistSettings({}, { ...changes }),
        reset,
        load,
        loadState: computed(() => loadState.value),
        ensureLoaded: loadSettings,
        captureContextPreference,
    };
}
