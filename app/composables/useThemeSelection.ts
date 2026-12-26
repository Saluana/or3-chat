/**
 * Theme Selection Composable
 * 
 * Manages theme selection with KV storage for cross-device sync.
 * Includes migration from legacy localStorage storage.
 */
import { ref, readonly } from 'vue';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb, type Or3DB } from '~/db/client';
import { getKvByName, setKvByName } from '~/db/kv';

const THEME_SELECTION_KV_KEY = 'theme_selection';
/** @deprecated Use KV storage via THEME_SELECTION_KV_KEY instead */
const LEGACY_STORAGE_KEY = 'activeTheme';

// Module-level singleton state. Loads/saves capture their originating database
// at admission: a delayed completion must never publish to — or persist into —
// a workspace that became active after the operation started.
const _selectedTheme = ref<string | null>(null);
let _loaded = false;
let _loadedDbName: string | null = null;
let _loadPromise: Promise<void> | null = null;
let _generation = -1;
let migration: Promise<void> | null = null;

function invalidateSelection() {
    _loaded = false;
    _loadedDbName = null;
    _loadPromise = null;
    _selectedTheme.value = null;
}
const unsubscribe = subscribeActiveWorkspaceDb(invalidateSelection);
if (import.meta.hot) import.meta.hot.dispose(unsubscribe);
const _saveRevisionByDb = new Map<string, number>();
const _saveQueueByDb = new Map<string, Promise<void>>();

function isStillCurrent(dbName: string): boolean {
    try {
        return getDb().name === dbName;
    } catch {
        return false;
    }
}

function readLegacyTheme() {
    try {
        return localStorage.getItem(LEGACY_STORAGE_KEY);
    } catch {
        return null;
    }
}

async function migrateFromLocalStorage(db: Or3DB, stored: string) {
    await setKvByName(THEME_SELECTION_KV_KEY, stored, db);
    try {
        if (readLegacyTheme() === stored) localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {
        // KV is authoritative even if storage access was revoked.
    }
}

async function loadSelection(capturedDb = getDb()): Promise<void> {
    const dbName = capturedDb.name;
    const generation = getWorkspaceGeneration();
    if (!isStillCurrent(dbName)) return;
    if (_loadedDbName !== dbName || _generation !== generation) {
        invalidateSelection();
        _loadedDbName = dbName;
        _generation = generation;
    }
    if (_loaded) return;
    if (_loadPromise) return _loadPromise;
    const current = () => generation === getWorkspaceGeneration() && isStillCurrent(dbName);
    const request = (async () => {
        try {
            // A global legacy key can be claimed by only one workspace.
            if (migration) await migration;
            if (!current()) return;
            const record = await getKvByName(THEME_SELECTION_KV_KEY, capturedDb);
            if (!current()) return;
            const stored = record?.value || readLegacyTheme();
            if (!record?.value && stored) {
                migration = migrateFromLocalStorage(capturedDb, stored);
                try {
                    await migration;
                } finally {
                    migration = null;
                }
                if (!current()) return;
            }
            _selectedTheme.value = stored;
            _loaded = true;
        } catch (error) {
            if (current()) console.error('[useThemeSelection] Failed to load theme selection:', error);
        }
    })();
    _loadPromise = request;
    try {
        await request;
    } finally {
        if (_loadPromise === request) _loadPromise = null;
    }
}

/**
 * Save theme selection to KV in the captured database. Revisions and the
 * write queue are scoped per database so a save admitted in one workspace
 * can neither overwrite another workspace nor be cancelled by it.
 */
async function saveSelection(themeName: string, capturedDb: Or3DB, generation: number): Promise<void> {
    const dbName = capturedDb.name;
    const revision = (_saveRevisionByDb.get(dbName) ?? 0) + 1;
    _saveRevisionByDb.set(dbName, revision);
    if (generation === getWorkspaceGeneration() && isStillCurrent(dbName)) {
        _selectedTheme.value = themeName;
    }
    const previous = _saveQueueByDb.get(dbName) ?? Promise.resolve();
    const next = previous.then(async () => {
        if (_saveRevisionByDb.get(dbName) !== revision) return;
        try {
            await setKvByName(THEME_SELECTION_KV_KEY, themeName, capturedDb);
        } catch (error) {
            console.error('[useThemeSelection] Failed to save theme selection:', error);
        }
    });
    _saveQueueByDb.set(dbName, next);
    await next;
}

/** Public composable API */
export function useThemeSelection() {
    // Trigger load on first use (client-side only)
    if (import.meta.client && !_loaded && !_loadPromise) {
        void loadSelection();
    }

    const selectedTheme = readonly(_selectedTheme);

    async function setSelectedTheme(themeName: string, capturedDb = getDb()) {
        const generation = getWorkspaceGeneration();
        await loadSelection(capturedDb); // Ensure loaded before modifying
        await saveSelection(themeName, capturedDb, generation);
    }

    return {
        selectedTheme,
        setSelectedTheme,
        ensureLoaded: loadSelection,
        isLoaded: () => _loaded && _generation === getWorkspaceGeneration(),
    };
}

/** Test-only reset for the module-level caches. */
export function __resetThemeSelectionForTests(): void {
    invalidateSelection();
    _generation = -1;
    _saveRevisionByDb.clear();
    _saveQueueByDb.clear();
}
