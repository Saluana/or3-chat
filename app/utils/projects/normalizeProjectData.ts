/**
 * @module app/utils/projects/normalizeProjectData
 *
 * Purpose:
 * Normalizes project entry lists from user or plugin inputs into a
 * predictable array shape.
 */

export type ProjectEntryKind = 'chat' | 'doc' | 'file';

/**
 * `ProjectEntry`
 *
 * Purpose:
 * Canonical project entry shape used in UI lists and menus.
 */
export interface ProjectEntry {
    id: string;
    name?: string;
    kind: ProjectEntryKind;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseEntriesArray(raw: unknown): unknown[] | null {
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string') {
        try {
            const parsed: unknown = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
    return null;
}

function coerceKind(value: unknown): ProjectEntryKind | null {
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === 'doc' || normalized === 'document') return 'doc';
        if (normalized === 'chat') return 'chat';
        if (normalized === 'file') return 'file';
    }
    return value === undefined ? 'chat' : null;
}

function coerceName(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
}

function normalizeEntry(value: unknown): ProjectEntry | null {
    if (typeof value === 'string') {
        const id = value.trim();
        return id ? { id, kind: 'chat' } : null;
    }
    if (!isPlainObject(value)) return null;
    const idRaw = value.id;
    if (typeof idRaw !== 'string') return null;
    const id = idRaw.trim();
    if (!id) return null;
    const name = coerceName(value.name);
    const kind = coerceKind(value.kind);
    if (!kind) return null;
    return name === undefined ? { id, kind } : { id, name, kind };
}

/**
 * `normalizeProjectData`
 *
 * Purpose:
 * Converts an unknown input into a normalized list of project entries.
 *
 * Behavior:
 * - Accepts arrays, JSON array strings, or single entry objects
 * - Skips invalid entries
 */
export function normalizeProjectData(raw: unknown): ProjectEntry[] {
    const arr = parseEntriesArray(raw);
    if (!arr || !arr.length) return [];
    const result: ProjectEntry[] = [];
    for (const entry of arr) {
        const normalized = normalizeEntry(entry);
        if (normalized) result.push(normalized);
    }
    return result;
}

/** Preserve extension entries and extra fields when an existing UI edits core entries. */
export function mergeProjectEntries(raw: unknown, entries: ProjectEntry[]): unknown[] {
    const original = parseEntriesArray(raw);
    if (raw != null && !original) throw new Error('Unsupported project membership format.');
    const remaining = new Map(entries.map(entry => [`${entry.kind}:${entry.id}`, entry]));
    const merged: unknown[] = [];
    const positions = new Map<string, number>();
    for (const value of original ?? []) {
        const known = normalizeEntry(value);
        if (!known) { merged.push(value); continue; }
        const key = `${known.kind}:${known.id}`;
        // Legacy IDs and object entries can refer to the same member.
        // Keep its first position and any extra fields from later copies.
        const index = positions.get(key);
        if (index !== undefined) {
            if (isPlainObject(value)) merged[index] = { ...value, ...(merged[index] as ProjectEntry) };
            continue;
        }
        const replacement = remaining.get(key);
        if (!replacement) continue;
        positions.set(key, merged.length);
        merged.push({ ...(isPlainObject(value) ? value : {}), ...replacement });
        remaining.delete(key);
    }
    return [...merged, ...remaining.values()];
}

/** Keep unrecognized extension entries verbatim when editing known memberships. */
export function preservedProjectEntries(data: unknown): unknown[] {
    if (data === null || data === undefined) return [];
    const entries: unknown = typeof data === 'string' ? JSON.parse(data) : data;
    if (!Array.isArray(entries)) throw new Error('This project has an unsupported membership format.');
    return entries as unknown[];
}

export function projectEntryIdentity(value: unknown): string | null {
    const entry = normalizeEntry(value);
    return entry ? `${entry.kind === 'doc' ? 'document' : entry.kind}:${entry.id}` : null;
}
