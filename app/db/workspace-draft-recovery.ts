import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { policyNumber } from '../../shared/config/operator-policy';
import type { Or3DB, WorkspaceDraftVersionRow, WorkspaceTabDraftRow } from './client';
import type { PersistedWorkspaceTabDraft } from '~/components/chat/chat-input/types';
import { newId } from './util';

export interface DraftBaseline {
    canonical: WorkspaceTabDraftRow | null;
    state: WorkspaceDraftVersionRow | null;
}
/** Only the head actually loaded into this composer can be handed to its new writer. */
export type DraftSource = { writer: string; sequence: number } | 'legacy';
const MAX_VERSIONS = policyNumber('chat.draftRecovery.maxVersionsPerAccount', 200);
export class DraftVersionCapacityError extends Error {
    constructor() {
        super('Saved draft versions are full. Review and explicitly discard unneeded versions, then retry.');
        this.name = 'DraftVersionCapacityError';
    }
}
export const draftCanonicalId = (account: string, tab: string) => `${account}\u0000${tab}`;
export const draftVersionId = (account: string, tab: string, writer: string) => `version:${account}\u0000${tab}\u0000${writer}`;
const stateId = (account: string, tab: string) => `state:${draftCanonicalId(account, tab)}`;
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export const LEGACY_JOURNAL_PREFIX = 'or3:tab-draft-journal:v1:';
export const JOURNAL_PREFIX = 'or3:tab-draft-journal:v2:';
export function journalStorage(): Storage | null {
    try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
}
export function draftJournalWriter(record: { writerId?: string }, raw: string): string {
    return record.writerId ?? `legacy-journal:${bytesToHex(sha256(new TextEncoder().encode(raw)))}`;
}

export interface JournalRecord {
    tabId: string;
    updatedAt: number;
    draft: PersistedWorkspaceTabDraft | null;
    writerId?: string;
    sequence?: number;
    baseline?: DraftBaseline;
    source?: DraftSource;
}

/** Deletion and hydration must agree on which writer owns each journal. */
export function parseDraftJournal(raw: string, key: string, prefix: string, tabId: string) {
    const record = JSON.parse(raw) as JournalRecord | null;
    const draft = record?.draft;
    if (!record || record.tabId !== tabId || typeof record.updatedAt !== 'number'
        || (draft !== null && (draft?.version !== 1 || typeof draft.text !== 'string'
            || !Array.isArray(draft.attachments) || !Array.isArray(draft.largeTextBlocks)))) {
        throw new Error('A saved draft journal could not be read.');
    }
    if (key.startsWith(LEGACY_JOURNAL_PREFIX)) return { record };
    const writerKey = `${prefix}${encodeURIComponent(tabId)}:${record.writerId}:`;
    if (typeof record.writerId !== 'string' || !record.writerId || record.writerId.includes(':')
        || !Number.isSafeInteger(record.sequence) || record.sequence! < 0 || key !== writerKey + record.sequence) {
        throw new Error('A saved draft journal does not match its key.');
    }
    return { record, writerKey };
}

/** A failed or debounced save can leave the journal as the only attachment owner. */
export async function hasJournaledDraftAttachment(db: Or3DB, workspace: string, hashes: ReadonlySet<string>): Promise<boolean> {
    const storage = journalStorage();
    if (!storage || !hashes.size) return false;
    const prefixes = [JOURNAL_PREFIX, LEGACY_JOURNAL_PREFIX].map(prefix => prefix + encodeURIComponent(workspace + '\u0000'));
    const heads = new Map<string, { sequence: number; attached: boolean }>();
    for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        const prefix = prefixes.find(value => key?.startsWith(value));
        if (!key || !prefix) continue;
        const raw = storage.getItem(key);
        if (!raw) continue;
        const [account, tab] = key.slice(prefix.length).split(':');
        if (account === undefined || tab === undefined) continue;
        let record: JournalRecord;
        let owner: string;
        try {
            owner = decodeURIComponent(account);
            record = parseDraftJournal(raw, key, prefix + account + ':', decodeURIComponent(tab)).record;
        } catch { continue; } // Malformed siblings have no recoverable ownership.
        const id = draftVersionId(owner, record.tabId, draftJournalWriter(record, raw));
        const sequence = record.sequence ?? 1;
        if ((heads.get(id)?.sequence ?? -1) >= sequence) continue;
        const refs: Array<{ hash: string } | null> = record.draft?.attachments ?? [];
        heads.set(id, { sequence, attached: refs.some(ref => ref && hashes.has(ref.hash)) });
    }
    // A retained legacy journal or failed removeItem can outlive an explicit discard.
    const matches = [...heads].filter(([, head]) => head.attached);
    if (!matches.length) return false;
    const floors = await db.workspace_draft_versions.bulkGet(matches.map(([id]) => id));
    return matches.some(([, head], i) => (floors[i]?.sequence ?? -1) < head.sequence);
}

export async function readDraftBaseline(db: Or3DB, account: string, tab: string): Promise<DraftBaseline> {
    return db.transaction('r', [db.workspace_tab_drafts, db.workspace_draft_versions], async () => ({
        canonical: await db.workspace_tab_drafts.get(draftCanonicalId(account, tab)) ?? null,
        state: await db.workspace_draft_versions.get(stateId(account, tab)) ?? null,
    }));
}

// A retired writer or empty sequence marker protects against stale retries
// without occupying a slot reserved for unsent content.
function occupiesDraftSlot(row: WorkspaceDraftVersionRow | undefined): boolean {
    return row?.kind === 'version' && row.draft !== null;
}

/** Every submitted snapshot and any displaced legacy row commit atomically. No clock ordering or pruning. */
export async function commitDraftVersion(db: Or3DB, input: {
    account: string; tab: string; writer: string; sequence: number;
    draft: PersistedWorkspaceTabDraft | null; baseline?: DraftBaseline;
    source?: DraftSource;
    /** Journal import archives a foreign/legacy writer, never changes canonical. */
    archiveOnly?: boolean;
}) {
    const archiveWriter = newId();
    return db.transaction('rw', [db.workspace_tab_drafts, db.workspace_draft_versions, db.file_meta], async () => {
        const canonical = await db.workspace_tab_drafts.get(draftCanonicalId(input.account, input.tab)) ?? null;
        const state = await db.workspace_draft_versions.get(stateId(input.account, input.tab)) ?? null;
        const id = draftVersionId(input.account, input.tab, input.writer);
        const own = await db.workspace_draft_versions.get(id);
        // A delayed set cannot resurrect a newer discard or replace a newer edit.
        if (own && own.sequence >= input.sequence) {
            return { persisted: own.draft, baseline: { canonical, state }, conflict: false, superseded: !equal(own.draft, input.draft) };
        }
        const conflict = input.baseline !== undefined
            ? !equal(input.baseline, { canonical, state })
            : canonical !== null;
        // Reload gives the composer a new writer. Transfer its previous slot in
        // this transaction only if the source has not advanced in another page.
        const source = input.source;
        let retired: WorkspaceDraftVersionRow | undefined;
        let releasedSlot = false;
        if (source && source !== 'legacy' && source.writer !== input.writer && !input.archiveOnly
            && typeof source.writer === 'string' && Number.isSafeInteger(source.sequence) && source.sequence >= 0) {
            const sourceId = draftVersionId(input.account, input.tab, source.writer);
            const previous = await db.workspace_draft_versions.get(sourceId);
            // A journal restored under quota pressure may be ahead of IDB or
            // absent there. Fence its retries too, without claiming a free slot.
            if (!previous || previous.sequence <= source.sequence) {
                releasedSlot = occupiesDraftSlot(previous);
                retired = { id: sourceId, account_key: input.account, tab_id: input.tab, writer_id: source.writer,
                    sequence: source.sequence, updated_at: previous?.updated_at ?? Date.now(), kind: 'retired', draft: null };
            }
        }
        const additions: WorkspaceDraftVersionRow[] = [];
        // Preserve legacy content unless this exact canonical row was restored.
        if (canonical && !(source === 'legacy' && !input.archiveOnly && input.baseline && !conflict)) {
            const matchesCanonical = (row: WorkspaceDraftVersionRow) => row.kind === 'version'
                && row.account_key === input.account && row.tab_id === input.tab && equal(row.draft, canonical.draft);
            const archived = (own && matchesCanonical(own)) || await db.workspace_draft_versions
                .where('[account_key+tab_id]').equals([input.account, input.tab]).and(matchesCanonical).first();
            if (!archived) {
                additions.push({ id: draftVersionId(input.account, input.tab, archiveWriter), account_key: input.account,
                    tab_id: input.tab, writer_id: archiveWriter, sequence: 0, kind: 'version',
                    updated_at: canonical.updated_at, draft: canonical.draft });
            }
        }
        const addedContent = additions.length + (input.draft ? 1 : 0)
            - (occupiesDraftSlot(own) ? 1 : 0) - (releasedSlot ? 1 : 0);
        if (addedContent > 0) {
            const versions = await db.workspace_draft_versions.where('account_key').equals(input.account).toArray();
            const contentVersions = versions.filter(occupiesDraftSlot).length;
            if (contentVersions + addedContent > MAX_VERSIONS) throw new DraftVersionCapacityError();
        }
        // Sharing file_meta with deletion serializes publication of attachment refs.
        // Missing bytes remain hash/name evidence and are reported by the loader.
        if (input.draft?.attachments.length) await db.file_meta.bulkGet(input.draft.attachments.map(ref => ref.hash));
        if (retired) await db.workspace_draft_versions.put(retired);
        if (additions.length) await db.workspace_draft_versions.bulkPut(additions);
        const version: WorkspaceDraftVersionRow = { id, account_key: input.account, tab_id: input.tab,
            writer_id: input.writer, sequence: input.sequence, updated_at: input.draft?.updatedAt ?? Date.now(),
            kind: 'version', draft: input.draft };
        await db.workspace_draft_versions.put(version);
        let nextCanonical = canonical; let nextState = state;
        if (!input.archiveOnly) {
            if (input.draft) {
                nextCanonical = { id: draftCanonicalId(input.account, input.tab), account_key: input.account,
                    tab_id: input.tab, updated_at: input.draft.updatedAt, draft: input.draft };
                await db.workspace_tab_drafts.put(nextCanonical);
            } else {
                await db.workspace_tab_drafts.delete(draftCanonicalId(input.account, input.tab));
                nextCanonical = null;
            }
            nextState = { ...version, id: stateId(input.account, input.tab), kind: 'state' };
            await db.workspace_draft_versions.put(nextState);
        }
        return { persisted: input.draft, baseline: { canonical: nextCanonical, state: nextState }, conflict, superseded: false };
    });
}

/** Includes legacy orphan tabs; account and physical DB are captured by callers. */
export async function listDraftVersions(db: Or3DB, account: string): Promise<WorkspaceDraftVersionRow[]> {
    return (await readDraftRows(db, account)).versions;
}

async function readDraftRows(db: Or3DB, account: string) {
    return db.transaction('r', [db.workspace_tab_drafts, db.workspace_draft_versions], async () => {
        const records = await db.workspace_draft_versions.where('account_key').equals(account).toArray();
        const canonicalRows = await db.workspace_tab_drafts.where('account_key').equals(account).toArray();
        const rows = records.filter(row => row.kind === 'version');
        for (const canonical of canonicalRows) {
            if (rows.some(row => row.tab_id === canonical.tab_id && equal(row.draft, canonical.draft))) continue;
            rows.push({ ...canonical, id: `canonical:${canonical.id}`, writer_id: 'legacy', sequence: 0, kind: 'version' });
        }
        const versions = rows.sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id));
        return { versions, canonicalRows, records };
    });
}

/** Restore writer hints and baselines from the same post-journal transaction. */
export async function readDraftSnapshot(db: Or3DB, account: string) {
    const { versions, canonicalRows, records } = await readDraftRows(db, account);
    const canonicalById = new Map<string, WorkspaceTabDraftRow>();
    const recordsById = new Map<string, WorkspaceDraftVersionRow>();
    for (const row of canonicalRows) canonicalById.set(row.id, row);
    for (const row of records) recordsById.set(row.id, row);
    const baselineFor = (tab: string): DraftBaseline => ({
        canonical: canonicalById.get(draftCanonicalId(account, tab)) ?? null,
        state: recordsById.get(stateId(account, tab)) ?? null,
    });
    return { versions, baselineFor };
}

/** Explicit removal requires the exact version displayed; concurrent edits fail visibly. */
export async function removeDraftVersion(db: Or3DB, account: string, displayed: WorkspaceDraftVersionRow): Promise<void> {
    if (displayed.account_key !== account) throw new Error('Draft account changed.');
    await db.transaction('rw', [db.workspace_tab_drafts, db.workspace_draft_versions], async () => {
        const canonicalId = draftCanonicalId(account, displayed.tab_id);
        if (displayed.id.startsWith('canonical:')) {
            const canonical = await db.workspace_tab_drafts.get(canonicalId);
            if (!canonical || !equal(canonical.draft, displayed.draft) || canonical.updated_at !== displayed.updated_at) throw new Error('This saved draft changed. Review it again.');
            await db.workspace_tab_drafts.delete(canonicalId);
        } else {
            const current = await db.workspace_draft_versions.get(displayed.id);
            if (!equal(current, displayed)) throw new Error('This saved draft changed. Review it again.');
            const state = await db.workspace_draft_versions.get(stateId(account, displayed.tab_id));
            const canonical = await db.workspace_tab_drafts.get(canonicalId);
            if (state?.writer_id === displayed.writer_id && state.sequence === displayed.sequence && equal(canonical?.draft ?? null, displayed.draft)) {
                await db.workspace_tab_drafts.delete(canonicalId);
                await db.workspace_draft_versions.put({ ...state, draft: null });
            }
            // Keep only an operation floor: a delayed retry of this explicitly
            // removed version cannot resurrect it. No attachment/content remains.
            await db.workspace_draft_versions.put({ ...displayed, kind: 'retired', draft: null });
        }
    });
}
