import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import { zipSync, strToU8 } from 'fflate';
import Dexie from 'dexie';
import { createOrRefFile } from '../files';
import * as files from '../files';
import { catalogWorkspaceFile } from '../workspace-files';
import { addProjectUpload, processProjectSource } from '~/utils/projects/source-intake';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../client';
import type { Thread } from '../schema';
import {
    readProjectWorkspace,
    saveProjectSettings,
    saveProjectMemory,
    saveProjectSource,
    deleteProjectWorkspace,
    moveChatToProject,
    resolveChatProject,
    ambiguousChatProjects,
    projectSettingsId,
} from '../project-workspace';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { capturedHistoryContext } from '~/utils/chat/history-reader';
import { forkThread } from '../branching';
import { forkThread as forkStoredThread } from '../threads';
import {
    readFamilyPage,
    readFamilyMembers,
} from '~/utils/sidebar/thread-families';
import { useProjectsCrud } from '~/composables/projects/useProjectsCrud';
import {
    buildProjectContext,
    assertProjectToolAllowed,
    filterProjectToolResult,
    finalizeProjectReceipt,
} from '~/utils/projects/context';

import { saveClassifiedProjectMemory } from '~/utils/projects/memory';
import { captureAutomaticMemories, createAutomaticMemoryCapture } from '~/utils/projects/automatic-memory';
import { reportError } from '~/utils/errors';
import * as projectContext from '~/utils/projects/operation';
import { defaultProjectSettings } from '~~/shared/projects/workspace';
import { useUserApiKey } from '~/core/auth/useUserApiKey';

const hookActions = vi.hoisted(() => vi.fn(async (_name: string, _payload?: unknown) => {}));
vi.mock('../../core/hooks/useHooks', () => ({
    tryGetHooks: () => ({ _engine: { doAction: hookActions } }),
    useHooks: () => ({
        applyFilters: async (_: string, value: unknown) => value,
        doAction: hookActions,
    }),
}));
vi.mock('#imports', async (load) => ({
    ...(await load<Record<string, unknown>>()),
    useRuntimeConfig: () => ({
        public: { ssrAuthEnabled: false, limits: { enabled: false } },
    }),
}));
vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {} }));
// Vite's worker build selects this browser entry; Vitest otherwise picks the
// Node entry, which expects Buffer rather than the worker's ArrayBuffer.
vi.mock('mammoth', async () => {
    const browser = await vi.importActual<{ default: typeof import('mammoth') }>('mammoth/mammoth.browser.js');
    return { default: browser.default };
});

// Failure inventory before production code: ambiguous legacy owners; stale edits;
// deleted projects; aborted/workspace-revoked writes; replacement loss; missing
// originals; retention leaks; internal records exposed as ordinary documents.
// This suite owns real Dexie transactions; UI journeys own browser/render behavior.
const db = getDb();
let revoked = false;
const scope = (): WorkspaceOperationScope => ({
    db,
    workspaceId: 'local',
    generation: 0,
    subject: null,
    writable: true,
    signal: new AbortController().signal,
    assertCurrent() {
        if (revoked) throw new Error('revoked');
    },
});
function threadRow(input: Pick<Thread, 'id'> & Partial<Thread>): Thread {
    return {
        clock: 0, created_at: 1, updated_at: 1, status: 'ready',
        deleted: false, pinned: false, forked: false,
        ...input,
    };
}


const project = (id: string, data: unknown[] = []) => ({
    id,
    name: id,
    data,
    clock: 0,
    created_at: 1,
    updated_at: 1,
    deleted: false,
});

beforeEach(async () => {
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network request in synthetic Projects test'); }));
    useUserApiKey().clearKey();
    hookActions.mockReset();
    hookActions.mockImplementation(async () => {});
    revoked = false;
    await db.open();
    await Promise.all([
        db.projects.clear(),
        db.threads.clear(),
        db.posts.clear(),
        db.file_meta.clear(),
        db.messages.clear(),
    ]);
    await db.projects.bulkPut([project('a'), project('b')]);
});

describe('persistent project workspace', () => {
    it.each([{ hlc: 'newer' }, { name: 'renamed' }, { data: ['new entry'] }])('preserves equal-clock project changes during delete (%j)', async change => {
        hookActions.mockImplementationOnce(async () => { await db.projects.update('a', change); });
        await expect(deleteProjectWorkspace(scope(), 'a', 0)).rejects.toThrow('Project changed');
        expect(await db.projects.get('a')).toMatchObject({ ...change, deleted: false });
    });

    // A declared image MIME must not bypass signature classification, including
    // when older clients already persisted a Ready revision for these bytes.
    it('extracts mislabeled images and keeps their text usable without a vision model', async () => {
        class TextWorker {
            onmessage?: (event: { data: unknown }) => void;
            onerror?: () => void;
            postMessage() {
                queueMicrotask(() => this.onmessage?.({ data: {
                    ok: true, text: 'SQLite project evidence.', partial: false, locations: [],
                } }));
            }
            terminate() {}
        }
        vi.stubGlobal('Worker', TextWorker);
        vi.stubGlobal('Blob', NodeBlob);
        const reads = vi.spyOn(files, 'getFileBlob');
        try {
            const file = Object.assign(new NodeBlob(['SQLite project evidence.'], { type: 'image/png' }), { name: 'evidence.txt' });
            const source = await addProjectUpload(scope(), 'a', file as unknown as File);
            expect(reads).not.toHaveBeenCalled();
            expect(hookActions).toHaveBeenCalledWith('project.source:action:processed', {
                workspaceId: 'local', projectId: 'a', sourceId: source.row.id,
                revisionId: source.value.current_revision_id, status: 'ready',
            });
            expect(source.value.revisions[0]).toMatchObject({ status: 'ready', coverage: 'full', text_hash: expect.any(String) });
            await saveProjectSource(scope(), 'a', { ...source.value, mode: 'always' }, source.row.id, source.row);
            await db.threads.put(threadRow({ id: 'text-image', project_id: 'a', clock: 1 }));
            const context = await buildProjectContext(scope(), 'text-image', 'SQLite', false);
            expect(context?.receipt.sources[0]).toMatchObject({ state: 'retrieved', excerpt: 'SQLite project evidence.' });
        } finally { reads.mockRestore(); vi.unstubAllGlobals(); }
    });

    async function extractedSource(mode: 'relevant' | 'always') {
        vi.stubGlobal('Blob', NodeBlob);
        await db.threads.put(threadRow({ id: 'source-chat', project_id: 'a', clock: 1 }));
        const original = await createOrRefFile(new NodeBlob(['Original nebula source'], { type: 'text/plain' }) as Blob, 'nebula.txt');
        const extracted = await createOrRefFile(new NodeBlob(['Nebula calibration is in August 2042.'], { type: 'text/plain' }) as Blob, 'extraction.txt');
        const catalog = await catalogWorkspaceFile(scope(), original.hash, { text: { text: 'Nebula catalog preview', coverage: 'prefix', indexed_bytes: 22 } });
        await saveProjectSource(scope(), 'a', { item_id: catalog.post.id, title: 'Nebula reference', kind: 'file', mode,
            current_revision_id: 'extraction', revisions: [{ id: 'extraction', original_hash: original.hash, text_hash: extracted.hash,
                status: 'ready', coverage: 'full', created_at: 1 }] }, 'source-binding');
        return { original, extracted, catalog };
    }
    it('reuses decoding across relevant searches but still checks bytes, identity and deletion', async () => {
        const { extracted } = await extractedSource('relevant');
        const text = vi.spyOn(NodeBlob.prototype, 'text');
        try {
            for (const term of ['nebula', 'calibration']) {
                const turn = await buildProjectContext(scope(), 'source-chat', term, false);
                expect(turn?.receipt.sources[0]?.excerpt).toContain('August 2042');
            }
            expect(text).toHaveBeenCalledTimes(1);
            await buildProjectContext({ ...scope(), subject: 'other' }, 'source-chat', 'nebula', false);
            await buildProjectContext({ ...scope(), generation: 10 }, 'source-chat', 'nebula', false);
            expect(text).toHaveBeenCalledTimes(3);
            await db.file_blobs.delete(extracted.hash);
            const missing = await buildProjectContext(scope(), 'source-chat', 'nebula', false);
            expect(missing?.receipt.sources[0]?.reason).toMatch(/unavailable/i);
            expect(JSON.stringify(missing?.messages)).not.toContain('August 2042');
            await db.file_meta.update(extracted.hash, { deleted: true });
            const deleted = await buildProjectContext(scope(), 'source-chat', 'nebula', false);
            expect(deleted?.receipt.sources[0]?.reason).toMatch(/unavailable/i);
        } finally { text.mockRestore(); }
    });
    it.each((['relevant', 'always'] as const).flatMap(mode =>
        (['missing-original', 'deleted-original', 'missing-extraction', 'deleted-extraction', 'missing-bytes'] as const)
            .map(change => ({ mode, change }))))('refuses unavailable cached source $change in $mode mode', async ({ mode, change }) => {
        const { original, extracted } = await extractedSource(mode);
        if (change === 'missing-original') await db.file_meta.delete(original.hash);
        if (change === 'deleted-original') await db.file_meta.update(original.hash, { deleted: true });
        if (change === 'missing-extraction') await db.file_meta.delete(extracted.hash);
        if (change === 'deleted-extraction') await db.file_meta.update(extracted.hash, { deleted: true });
        if (change === 'missing-bytes') await db.file_blobs.delete(extracted.hash);
        const running = buildProjectContext(scope(), 'source-chat', 'nebula calibration', false);
        if (mode === 'always') await expect(running).rejects.toThrow(/unavailable/i);
        else {
            const snapshot = await running;
            expect(snapshot?.receipt.sources[0]).toMatchObject({ state: 'available', reason: expect.stringMatching(/unavailable/i) });
            expect(JSON.stringify(snapshot?.messages)).not.toMatch(/calibration|catalog preview/);
        }
    });
    it.each((['relevant', 'always'] as const).flatMap(mode =>
        (['original', 'extraction', 'catalog'] as const).map(change => ({ mode, change }))))(
        'revalidates the $change after cached decoding in $mode mode', async ({ mode, change }) => {
        const { original, extracted, catalog } = await extractedSource(mode);
        const text = NodeBlob.prototype.text;
        const decoding = vi.spyOn(NodeBlob.prototype, 'text').mockImplementationOnce(async function(this: NodeBlob) {
            if (change === 'catalog') await db.posts.update(catalog.post.id, { file_hashes: '[]' });
            else await db.file_meta.update(change === 'original' ? original.hash : extracted.hash, { deleted: true });
            return text.call(this);
        });
        try {
            const running = buildProjectContext(scope(), 'source-chat', 'nebula calibration', false);
            if (mode === 'always') await expect(running).rejects.toThrow(/unavailable/i);
            else {
                const snapshot = await running;
                expect(snapshot?.receipt.sources[0]?.reason).toMatch(/unavailable/i);
                expect(JSON.stringify(snapshot?.messages)).not.toContain('August 2042');
            }
        } finally { decoding.mockRestore(); }
    });
    // Many extraction blobs must not all decode on every send. Facts beyond
    // catalog previews still need to be discoverable within the retrieval budget.
    it('bounds extraction decoding per turn while retaining late-file passages', async () => {
        await db.threads.put(threadRow({ id: 'bounded-files', project_id: 'a', clock: 1 }));
        for (let i = 0; i < 12; i++) {
            const text = 'Unrelated filler. '.repeat(62000) + '\nNebula calibration is in August 2042. File ' + i;
            const file = await createOrRefFile(new NodeBlob([text], { type: 'text/plain' }) as Blob, 'reference-' + i + '.txt');
            const item = await catalogWorkspaceFile(scope(), file.hash, { text: { text: text.slice(0, 16000), coverage: 'prefix', indexed_bytes: 16000 } });
            await saveProjectSource(scope(), 'a', { item_id: item.post.id, title: 'Reference ' + i, kind: 'file', mode: 'relevant',
                current_revision_id: 'extracted', revisions: [{ id: 'extracted', original_hash: file.hash, text_hash: file.hash,
                    status: 'ready', coverage: 'full', created_at: 1 }] }, 'bounded-binding-' + i);
        }
        let decodedBytes = 0;
        const original = NodeBlob.prototype.text;
        const text = vi.spyOn(NodeBlob.prototype, 'text').mockImplementation(function(this: NodeBlob) {
            decodedBytes += this.size; return original.call(this);
        });
        try {
            const snapshot = await buildProjectContext(scope(), 'bounded-files', 'nebula calibration', false);
            expect(JSON.stringify(snapshot?.messages)).toContain('calibration is in August 2042');
            expect(decodedBytes).toBeGreaterThan(0);
            expect(decodedBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
            expect(snapshot?.receipt.sources.some(source => source.reason?.includes('budget'))).toBe(true);
        } finally { text.mockRestore(); }
    });
    // Authorization must remain fresh without loading unrelated project records,
    // memories or sources. Null legacy owners and ambiguous associations remain supported.
    it('resolves ordinary and legacy owners without a full project scan', async () => {
        await db.projects.bulkPut(Array.from({ length: 100 }, (_, i) => project('noise-' + i)));
        await db.threads.put(threadRow({ id: 'ordinary', project_id: null, clock: 1 }));
        const reads: string[] = [];
        const reading = (row: { id: string }) => { reads.push(row.id); return row; };
        db.projects.hook('reading', reading);
        try {
            expect(await resolveChatProject(db, 'ordinary')).toBeNull();
            expect(reads).toEqual([]);
            await db.projects.update('a', { data: ['ordinary'] }); reads.length = 0;
            expect(await resolveChatProject(db, 'ordinary')).toBe('a');
            expect(reads).toEqual(['a']);
            await db.projects.update('b', { data: [{ id: 'ordinary', kind: 'chat' }] });
            await expect(resolveChatProject(db, 'ordinary')).rejects.toThrow(/more than one project/);
            await db.projects.update('b', { deleted: true });
            expect(await resolveChatProject(db, 'ordinary')).toBe('a');
        } finally { db.projects.hook('reading').unsubscribe(reading); }
    });

    it('authorizes a targetless tool using only the project and settings row', async () => {
        await db.threads.put(threadRow({ id: 'origin-policy', project_id: 'a', clock: 1 }));
        const state = await readProjectWorkspace(db, 'a');
        const settings = await saveProjectSettings(scope(), 'a', { ...state.settings, tools: { workspace_search: { mode: 'enabled', resources: [] } } }, null);
        await db.posts.bulkPut(Array.from({ length: 100 }, (_, i) => ({ id: 'irrelevant-memory-' + i,
            postType: 'or3:project-memory', title: 'a', content: JSON.stringify({ version: 1, text: 'Unused fact', kind: 'fact' }),
            clock: 1, created_at: 1, updated_at: 1, deleted: false })));
        const reads: string[] = [];
        const reading = (row: { id: string }) => { reads.push(row.id); return row; };
        db.posts.hook('reading', reading);
        try {
            const args: Record<string, unknown> = {};
            await assertProjectToolAllowed(scope(), 'origin-policy', 'workspace_search', args, undefined, 'a');
            expect(args.projectId).toBe('a');
            expect(reads).toEqual([settings.id]);
            await db.posts.update(settings.id, { content: JSON.stringify({ ...state.settings, tools: { workspace_search: { mode: 'disabled', resources: [] } } }) });
            await expect(assertProjectToolAllowed(scope(), 'origin-policy', 'workspace_search', {}, undefined, 'a')).rejects.toThrow(/disabled/);
        } finally { db.posts.hook('reading').unsubscribe(reading); }
    });
    // Failure inventory: an abandoned Processing row stays stuck after reload;
    // expiration must be visible without writing through revoked/read-only scopes.
    it('shows expired extraction as retryable failure without modifying its stored revision', async () => {
        await db.posts.put({ id: 'interrupted-note', title: 'Interrupted', postType: 'doc', content: '{"type":"doc","content":[]}',
            clock: 1, created_at: 1, updated_at: 1, deleted: false });
        const saved = await saveProjectSource(scope(), 'a', { item_id: 'interrupted-note', title: 'Interrupted', kind: 'document', mode: 'relevant',
            current_revision_id: 'interrupted', revisions: [{ id: 'interrupted', status: 'processing', coverage: 'none', created_at: 1 }] });
        revoked = true;
        const read = await readProjectWorkspace(db, 'a');
        expect(read.sources[0]?.value.revisions[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/interrupted|retry/i) });
        expect(await db.posts.get(saved.row.id)).toEqual(saved.row);
    });

    // This exercises the actual DOCX worker/Mammoth parser. PDF is unrelated to
    // these archive cases; network, OCR and browser worker startup remain E2E-owned.
    it('reports image-only and mixed-media DOCX extraction honestly', async () => {
        const messages: unknown[] = [];
        const workerSelf = self;
        const originalHandler = workerSelf.onmessage;
        const postMessage = vi.spyOn(workerSelf, 'postMessage').mockImplementation(value => {
            if (typeof value?.ok === 'boolean') messages.push(value);
        });
        try {
            await import('../../workers/project-extraction.worker');
            for (const text of ['', 'Readable paragraph']) {
                const zipped = zipSync({
                    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
                    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
                    'word/document.xml': strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`),
                    'word/media/image.png': new Uint8Array([1]),
                });
                await workerSelf.onmessage!.call(workerSelf, { data: { bytes: zipped.buffer as ArrayBuffer, name: 'media.docx' } } as MessageEvent<{ bytes: ArrayBuffer; name: string }>);
            }
            expect(messages[0]).toMatchObject({ ok: false, error: expect.stringMatching(/readable text/i) });
            expect(messages[1]).toMatchObject({ ok: true, partial: true, text: expect.stringContaining('Readable paragraph') });
        } finally { workerSelf.onmessage = originalHandler; postMessage.mockRestore(); }
    });
    // Failure inventory: asynchronous preparation expires IndexedDB writes;
    // failed after-hooks misreport durable forks; preparation can move the
    // source and must not admit a branch with stale ownership.
    it.each(['branch', 'stored'] as const)('fences %s forks around asynchronous lifecycle hooks', async writer => {
        await db.threads.put(threadRow({ id: 'fork-source', title: 'Source', project_id: 'a', clock: 1 }));
        await db.messages.put({ id: 'fork-anchor', thread_id: 'fork-source', role: 'user', index: 1000,
            clock: 1, created_at: 1, updated_at: 1, deleted: false });
        const prefix = writer === 'branch' ? 'branch.fork' : 'db.threads.fork';
        const observations: boolean[] = [];
        hookActions.mockImplementation(async name => {
            if (!name.startsWith(prefix)) return;
            await new Promise(resolve => setTimeout(resolve, 10));
            observations.push(Boolean(Dexie.currentTransaction));
            if (name.endsWith(':after')) throw new Error('Notification failed');
        });
        const run = () => writer === 'branch'
            ? forkThread({ sourceThreadId: 'fork-source', anchorMessageId: 'fork-anchor', mode: 'copy' }).then(result => result.thread)
            : forkStoredThread('fork-source', {}, { copyMessages: true });
        const fork = await run();
        expect(observations).toEqual([false, false]);
        expect(await db.threads.get(fork.id)).toMatchObject({ project_id: 'a', parent_thread_id: 'fork-source' });
        expect(await db.messages.where('thread_id').equals(fork.id).count()).toBe(1);
        expect((await db.projects.get('a'))?.data).toContainEqual(expect.objectContaining({ id: fork.id, kind: 'chat' }));
        hookActions.mockImplementation(async name => {
            if (name === `${prefix}:action:before`) await db.threads.update('fork-source', { project_id: 'b', clock: 2 });
        });
        await expect(run()).rejects.toThrow(/changed/i);
        expect(await db.threads.count()).toBe(2);
    });
    // Failure inventory: a timer in a reference notification closes the source
    // transaction; a throwing notification misreports a committed save; a later
    // missing hash must roll back all ownership changes without notifying;
    // nested saves must wait for the outer commit and remain silent on rollback.
    it.each(['delayed', 'throwing', 'rollback', 'soft-delete', 'hard-delete', 'outer-commit', 'outer-rollback'] as const)('commits source ownership before %s reference notifications', async mode => {
        const hash = 'sha256:' + '4'.repeat(64);
        await db.file_meta.put({ hash, name: 'Original', mime_type: 'text/plain', kind: 'file',
            size_bytes: 1, ref_count: 0, clock: 1, created_at: 1, updated_at: 1, deleted: false });
        await db.posts.put({ id: 'hook-original', postType: 'or3:file', title: 'Original', content: '',
            file_hashes: JSON.stringify([hash]), clock: 1, created_at: 1, updated_at: 1, deleted: false });
        const notifications: Array<{ transaction: boolean; source: boolean; references: number | undefined }> = [];
        hookActions.mockImplementation(async name => {
            if (name !== 'db.files.refchange:action:after') return;
            await new Promise(resolve => setTimeout(resolve, 10));
            const source = await db.posts.get('hook-binding');
            notifications.push({ transaction: Boolean(Dexie.currentTransaction),
                source: Boolean(source && !source.deleted),
                references: (await db.file_meta.get(hash))?.ref_count });
            if (mode === 'throwing') throw new Error('Notification unavailable');
        });
        const value = { item_id: 'hook-original', kind: 'file' as const, title: 'Original', mode: 'relevant' as const,
            current_revision_id: 'r1', revisions: [{ id: 'r1', original_hash: hash,
                ...(mode === 'rollback' ? { text_hash: 'sha256:' + '5'.repeat(64) } : {}),
                status: 'ready' as const, coverage: 'full' as const, created_at: 1 }] };
        const write = mode.startsWith('outer-')
            ? db.transaction('rw', db.tables, async () => {
                const saved = await db.transaction('rw', db.tables, () =>
                    saveProjectSource(scope(), 'a', value, 'hook-binding'));
                expect(hookActions.mock.calls.filter(([name]) => name.endsWith(':after'))).toEqual([]);
                if (mode === 'outer-rollback') throw new Error('Outer transaction rolled back');
                return saved;
            })
            : saveProjectSource(scope(), 'a', value, 'hook-binding');
        if (mode === 'rollback' || mode === 'outer-rollback') {
            await expect(write).rejects.toThrow(mode === 'rollback' ? 'unavailable' : 'Outer transaction rolled back');
            expect(await db.posts.get('hook-binding')).toBeUndefined();
            expect((await db.file_meta.get(hash))?.ref_count).toBe(0);
            expect((await db.projects.get('a'))?.data).toEqual([]);
            expect(notifications).toEqual([]);
        } else {
            await expect(write).resolves.toMatchObject({ row: { id: 'hook-binding' } });
            await vi.waitFor(() => expect(notifications).toEqual([{ transaction: false, source: true, references: 1 }]));
            await vi.waitFor(() => expect(hookActions).toHaveBeenCalledWith('db.posts.upsert:action:after', expect.objectContaining({ entity: expect.objectContaining({ id: 'hook-binding' }) })));
            expect((await db.projects.get('a'))?.data).toEqual([{ id: 'hook-original', kind: 'file', name: 'Original' }]);
            if (mode === 'soft-delete' || mode === 'hard-delete') {
                notifications.length = 0;
                const owner = (await db.projects.get('a'))!;
                await expect(deleteProjectWorkspace(scope(), 'a', owner.clock, mode === 'hard-delete')).resolves.toBeUndefined();
                expect(notifications).toEqual([{ transaction: false, source: false, references: 0 }]);
                expect(await db.projects.get('a')).toEqual(mode === 'hard-delete' ? undefined : expect.objectContaining({ deleted: true }));
            }
        }
    });
    // Project family headers must not use a foreign root as their title or
    // mutation/navigation target. Existing family tests share one owner.
    it.each(['explicit', 'legacy'] as const)('keeps a project family header on its permitted member with %s root ownership', async ownership => {
        const row = (id: string, projectId?: string) => threadRow({
            id,
            title: id === 'root' ? 'Private foreign root' : 'Permitted project branch',
            project_id: projectId,
            clock: 1,
        });
        await db.threads.bulkPut([row('root', ownership === 'explicit' ? 'b' : undefined),
            { ...row('child', 'a'), parent_thread_id: 'root', branch_mode: 'reference' as const, updated_at: 2 }]);
        if (ownership === 'legacy') await db.projects.put(project('b', [{ kind: 'chat', id: 'root' }]));
        const page = await readFamilyPage(db, { limit: 10, type: 'thread', filter: { projectId: 'a' } });
        expect(page.items).toHaveLength(1);
        expect(page.items[0]).toMatchObject({ id: 'child', title: 'Permitted project branch', family: { kind: 'group-header' } });
        expect(page.items[0]?.family?.originalId).toBeUndefined();
        await db.threads.update('root', { project_id: 'a' });
        const permitted = await readFamilyPage(db, { limit: 10, type: 'thread', filter: { projectId: 'a' } });
        expect(permitted.items[0]).toMatchObject({ title: 'Private foreign root', family: { originalId: 'root' } });
    });

    // Legacy chat ownership must agree across activity and both ordinary fork
    // writers. Membership edits must tolerate unchanged deleted references and
    // roll back earlier moves when a newly requested target is unavailable.
    it('shows unambiguous legacy activity and preserves ownership in ordinary forks', async () => {
        await db.threads.put(threadRow({ id: 'legacy', title: 'Legacy chat' }));
        await db.projects.put(project('a', [{ id: 'legacy', kind: 'chat' }]));
        await db.messages.put({
            id: 'anchor',
            thread_id: 'legacy',
            role: 'user',
            data: { content: 'Start here' },
            index: 1000,
            clock: 0,
            created_at: 1,
            updated_at: 1,
            deleted: false,
        });
        const activity = await readFamilyPage(db, {
            limit: 10,
            type: 'thread',
            filter: { projectId: 'a' },
        });
        expect(activity.items.map((item) => item.id)).toContain('legacy');
        const branch = await forkThread({
            sourceThreadId: 'legacy',
            anchorMessageId: 'anchor',
            mode: 'reference',
        });
        const copy = await forkStoredThread(
            'legacy',
            {},
            { copyMessages: true },
        );
        expect(
            (
                await readFamilyMembers(db, 'legacy', 10, { projectId: 'a' })
            ).members.map((member) => member.id),
        ).toContain('legacy');
        for (const fork of [branch.thread, copy]) {
            expect(await resolveChatProject(db, fork.id)).toBe('a');
            expect((await db.projects.get('a'))?.data).toContainEqual({
                kind: 'chat',
                id: fork.id,
                name: fork.title,
            });
        }
        await db.projects.put(project('b', [{ id: 'legacy', kind: 'chat' }]));
        const ambiguous = await readFamilyPage(db, {
            limit: 10,
            type: 'thread',
            filter: { projectId: 'b' },
        });
        expect(ambiguous.items.map((item) => item.id)).not.toContain('legacy');
    });

    it('keeps project membership edits atomic without rewriting deleted unchanged chats', async () => {
        await db.threads.bulkPut(
            [
                { id: 'gone', project_id: 'a', deleted: true },
                { id: 'moving', project_id: 'b', deleted: false },
            ].map((row) => ({
                ...row,
                clock: 0,
                created_at: 1,
                updated_at: 1,
                status: 'ready',
                forked: false,
                pinned: false,
            })),
        );
        await db.projects.put(project('a', [{ id: 'gone', kind: 'chat' }]));
        const crud = useProjectsCrud();
        await crud.updateProjectEntries('a', [
            { id: 'gone', kind: 'chat' },
            { id: 'doc', kind: 'doc' },
        ]);
        expect((await db.projects.get('a'))?.data).toContainEqual({
            id: 'doc',
            kind: 'doc',
        });
        await expect(
            crud.updateProjectEntries('a', [
                { id: 'moving', kind: 'chat' },
                { id: 'missing', kind: 'chat' },
            ]),
        ).rejects.toThrow(/unavailable/i);
        expect((await db.threads.get('moving'))?.project_id).toBe('b');
        expect((await db.projects.get('a'))?.data).toContainEqual({
            id: 'doc',
            kind: 'doc',
        });
    });

    // Same-clock LWW sync can change membership while hooks prepare an edit;
    // only the list the editor actually read may be replaced.
    it('refuses a membership edit replaced by sync at the same clock', async () => {
        const synced = [{ id: 'synced-document', kind: 'doc' }];
        hookActions.mockImplementation(async name => {
            if (name === 'db.projects.upsert:action:before')
                await db.projects.update('a', { data: synced, hlc: '2:0:remote' });
        });
        await expect(useProjectsCrud().updateProjectEntries('a', [
            { id: 'local-document', kind: 'doc' },
        ])).rejects.toThrow(/changed/i);
        expect((await db.projects.get('a'))?.data).toEqual(synced);
    });

    // Entity IDs belong to separate tables. Renaming a chat must not turn an
    // equally named document/file membership into another chat reference.
    it('synchronizes entry titles only within the requested entity kind', async () => {
        await db.projects.put(project('a', [
            { id: 'same-id', kind: 'chat', name: 'Chat' },
            { id: 'same-id', kind: 'doc', name: 'Document', color: 'blue' },
            { id: 'same-id', kind: 'file', name: 'File' },
        ]));
        expect(await useProjectsCrud().syncProjectEntryTitle('same-id', 'chat', 'Renamed')).toBe(1);
        expect((await db.projects.get('a'))?.data).toEqual([
            { id: 'same-id', kind: 'chat', name: 'Renamed' },
            { id: 'same-id', kind: 'doc', name: 'Document', color: 'blue' },
            { id: 'same-id', kind: 'file', name: 'File' },
        ]);
    });
    // Destructive failure inventory: stale/revoked deletion must roll back;
    // deleting a project must retain chats/catalog originals and release internal owners.
    it('deletes project policy atomically while retaining underlying work', async () => {
        await db.threads.put(threadRow({ id: 'retained-chat', project_id: 'a' }));
        await saveProjectMemory(scope(), 'a', { text: 'Old fact' });
        await expect(deleteProjectWorkspace(scope(), 'a', 100)).rejects.toThrow(
            'changed',
        );
        expect((await db.projects.get('a'))?.deleted).toBe(false);
        await deleteProjectWorkspace(scope(), 'a', 0);
        expect((await db.projects.get('a'))?.deleted).toBe(true);
        expect((await db.threads.get('retained-chat'))?.project_id).toBeNull();
        expect((await db.threads.get('retained-chat'))?.deleted).toBe(false);
        expect(
            (
                await db.posts
                    .where('postType')
                    .equals('or3:project-memory')
                    .first()
            )?.deleted,
        ).toBe(true);
    });

    // Notification failures happen after commit and must neither report a failed
    // deletion nor prevent notification of the other affected entities.
    it.each(['soft', 'hard'] as const)('retains a successful %s deletion when after-hooks fail', async mode => {
        await db.threads.put(threadRow({ id: 'delete-hook-chat', project_id: 'a' }));
        hookActions.mockImplementation(async name => {
            if (name === 'db.threads.upsert:action:after' || name === `db.projects.delete:action:${mode}:after`)
                throw new Error('Notification failed');
        });
        await expect(deleteProjectWorkspace(scope(), 'a', 0, mode === 'hard')).resolves.toBeUndefined();
        expect(await db.projects.get('a')).toEqual(mode === 'hard' ? undefined : expect.objectContaining({ deleted: true }));
        expect((await db.threads.get('delete-hook-chat'))?.project_id).toBeNull();
        expect(hookActions).toHaveBeenCalledWith(`db.projects.delete:action:${mode}:after`, expect.anything());
    });

    it('captures only the owning project context and enforces disabled and out-of-project tool reads', async () => {
        await db.threads.bulkPut(
            ['a', 'b'].map((project_id) => threadRow({ id: 'chat-' + project_id, project_id })),
        );
        for (const id of ['a', 'b']) {
            const state = await readProjectWorkspace(db, id);
            await saveProjectSettings(
                scope(),
                id,
                {
                    ...state.settings,
                    instructions: 'Instructions ' + id,
                    tools: { dangerous: { mode: 'disabled', resources: [] } },
                },
                null,
            );
            await saveProjectMemory(scope(), id, {
                text: 'Decision ' + id,
                kind: 'decision',
            });
        }
        const snapshot = await buildProjectContext(
            scope(),
            'chat-a',
            'help',
            false,
        );
        expect(snapshot?.receipt.instructions).toBe('Instructions a');
        expect(snapshot?.receipt.memories.map((m) => m.text)).toEqual([
            'Decision a',
        ]);
        expect(
            finalizeProjectReceipt(snapshot!, snapshot!.messages).instructions,
        ).toBe('Instructions a');
        await moveChatToProject(scope(), 'chat-a', 'b');
        await expect(
            assertProjectToolAllowed(
                scope(),
                'chat-a',
                'workspace_search',
                { query: 'decisions' },
                undefined,
                'a',
            ),
        ).rejects.toThrow('changed projects');
        await moveChatToProject(scope(), 'chat-a', 'a');
        expect(JSON.stringify(snapshot)).not.toContain('Decision b');
        await expect(
            assertProjectToolAllowed(scope(), 'chat-a', 'dangerous', {}),
        ).rejects.toThrow(/disabled/i);
        await expect(
            assertProjectToolAllowed(scope(), 'chat-a', 'read_thread', {
                threadId: 'chat-b',
            }),
        ).rejects.toThrow(/project/i);
        await expect(
            assertProjectToolAllowed(scope(), 'chat-a', 'read_thread', {
                threadId: 'chat-a',
            }),
        ).resolves.toBeUndefined();
    });
    it('persists explicit settings/memory and rejects stale edits and revoked writes', async () => {
        const original = await readProjectWorkspace(db, 'a');
        const saved = await saveProjectSettings(
            scope(),
            'a',
            { ...original.settings, instructions: 'Use metric units' },
            null,
        );
        await expect(
            saveProjectSettings(scope(), 'a', original.settings, null),
        ).rejects.toThrow(/changed/i);
        await db.threads.put(threadRow({ id: 'source', project_id: 'a' }));
        await db.messages.put({
            id: 'm',
            thread_id: 'source',
            role: 'user',
            index: 0,
            order_key: '0:m',
            data: { content: 'Launch is Friday' },
            clock: 0,
            created_at: 1,
            updated_at: 1,
            deleted: false,
        });
        await saveProjectMemory(scope(), 'a', {
            text: 'Launch is Friday',
            kind: 'decision',
            source_message_id: 'm',
        });
        const reread = await readProjectWorkspace(db, 'a');
        expect(reread.settings.instructions).toBe('Use metric units');
        expect(reread.memories.map((m) => m.value.text)).toEqual([
            'Launch is Friday',
        ]);
        expect((await readProjectWorkspace(db, 'b')).memories).toEqual([]);
        revoked = true;
        await expect(
            saveProjectSettings(
                scope(),
                'a',
                { ...reread.settings, instructions: 'changed' },
                saved.clock,
            ),
        ).rejects.toThrow('revoked');
        expect(
            (await readProjectWorkspace(db, 'a')).settings.instructions,
        ).toBe('Use metric units');
    });

    // LWW applies a remote revision with a higher HLC at the same clock. An
    // editor holding the earlier revision must not silently overwrite it or
    // resurrect a remote tombstone with unchanged content.
    it.each(['content', 'deletion'] as const)('refuses an edit whose %s was replaced by sync at the same clock', async change => {
        const original = await readProjectWorkspace(db, 'a');
        const opened = await saveProjectSettings(scope(), 'a', { ...original.settings, instructions: 'Local draft base' }, null);
        const synced = { ...opened, ...(change === 'deletion' ? { deleted: true }
            : { content: JSON.stringify({ ...original.settings, instructions: 'Remote winner' }) }) };
        await db.posts.put(synced);
        await expect(
            saveProjectSettings(scope(), 'a', { ...original.settings, instructions: 'Stale local edit' }, opened),
        ).rejects.toThrow(/changed/i);
        expect(await db.posts.get(opened.id)).toEqual(synced);
    });

    // Approval is an await boundary: changing either owner while the user is
    // reviewing must refuse execution, rather than discover the move after a write.
    it('reauthorizes originating and target ownership after approval', async () => {
        await db.threads.bulkPut(
            ['origin', 'target'].map((id) => threadRow({ id })),
        );
        await moveChatToProject(scope(), 'origin', 'a');
        await moveChatToProject(scope(), 'target', 'a');
        const settings = await readProjectWorkspace(db, 'a');
        await saveProjectSettings(
            scope(),
            'a',
            {
                ...settings.settings,
                tools: {
                    send_message_to_thread: { mode: 'ask', resources: [] },
                },
            },
            null,
        );
        for (const moved of ['origin', 'target']) {
            await expect(
                assertProjectToolAllowed(
                    scope(),
                    'origin',
                    'send_message_to_thread',
                    { threadId: 'target' },
                    async () => {
                        await moveChatToProject(scope(), moved, 'b');
                        return true;
                    },
                    'a',
                ),
            ).rejects.toThrow(/project|context/i);
            await moveChatToProject(scope(), moved, 'a');
        }
    });

    // Excluding a chat governs reuse from other chats, not that chat's own
    // lineage traversal. Existing project tests did not enter the history reader.
    it('permits current-chat history when excluded while refusing other excluded chats', async () => {
        await db.threads.bulkPut(
            ['origin', 'excluded'].map((id) => threadRow({ id, project_id: 'a' })),
        );
        const state = await readProjectWorkspace(db, 'a');
        await saveProjectSettings(
            scope(),
            'a',
            { ...state.settings, excluded_chat_ids: ['origin', 'excluded'] },
            null,
        );
        const history = capturedHistoryContext(
            {
                subject: null,
                workspaceId: 'local',
                threadId: 'origin',
                messageId: null,
                callId: 'read',
                requestId: 'read',
                abortSignal: new AbortController().signal,
                projectId: 'a',
            },
            () => '1',
        );
        expect(
            (await history.read({ kind: 'thread', thread_id: 'origin' })).thread
                ?.id,
        ).toBe('origin');
        await expect(
            history.read({ kind: 'thread', thread_id: 'excluded' }),
        ).rejects.toThrow(/permitted project memory/i);
    });

    it('refuses ambiguous legacy ownership and atomically moves a chat preserving extension entries', async () => {
        const thread = threadRow({ id: 'chat', title: 'Chat' });
        await db.threads.put(thread);
        await db.projects.bulkPut([
            project('a', [
                { id: 'chat', kind: 'chat', color: 'blue' },
                { kind: 'custom', payload: 42 },
            ]),
            project('b', [{ id: 'chat', kind: 'chat' }]),
        ]);
        await expect(resolveChatProject(db, 'chat')).rejects.toThrow(
            /more than one project/i,
        );
        await moveChatToProject(scope(), 'chat', 'b');
        expect(await resolveChatProject(db, 'chat')).toBe('b');
        expect((await db.projects.get('a'))?.data).toEqual([
            { kind: 'custom', payload: 42 },
        ]);
        expect((await db.threads.get('chat'))?.project_id).toBe('b');
        expect((await db.projects.get('b'))?.data).toContainEqual({
            id: 'chat',
            kind: 'chat',
            name: 'Chat',
            color: 'blue',
        });
    });

    // Indexed legacy membership already trims IDs and normalizes kind spelling.
    // Resolution and movement must use that same identity to avoid ghosts.
    it.each([' chat ', { id: ' chat ', kind: ' CHAT ', color: 'blue' }])('resolves and removes normalized legacy membership %j', async entry => {
        await db.threads.put(threadRow({ id: 'chat', title: 'Chat' }));
        await db.projects.put(project('a', [entry]));
        expect(await resolveChatProject(db, 'chat')).toBe('a');
        await moveChatToProject(scope(), 'chat', 'b');
        expect((await db.projects.get('a'))?.data).toEqual([]);
        expect((await db.projects.get('b'))?.data).toContainEqual(expect.objectContaining({ id: 'chat', kind: 'chat' }));
        expect(await resolveChatProject(db, 'chat')).toBe('b');
    });

    // The composer's banner lists every legacy folder until the user keeps the chat in one.
    it('lists each legacy project of an ambiguous chat until the user keeps it in one', async () => {
        await db.threads.put(threadRow({ id: 'listed', title: 'Listed' }));
        await db.projects.bulkPut([project('a', [{ id: 'listed', kind: 'chat' }]), project('b', [{ id: 'listed', kind: 'chat' }])]);
        expect((await ambiguousChatProjects(db, 'listed')).map((row) => row.id).sort()).toEqual(['a', 'b']);
        await moveChatToProject(scope(), 'listed', 'a');
        expect(await ambiguousChatProjects(db, 'listed')).toEqual([]);
        expect(await resolveChatProject(db, 'listed')).toBe('a');
        expect((await db.projects.get('b'))?.data).toEqual([]);
    });

    // Branches share provenance: joining moves the family, and leaving releases only the
    // branches that project owned, so a chat owned elsewhere keeps its membership.
    it('moves a branch family together and, when leaving, releases only its own project branches', async () => {
        const branch = (id: string, parent: string | null, owner: string | null) => threadRow({
            id,
            title: id,
            parent_thread_id: parent,
            root_thread_id: 'family',
            project_id: owner,
            forked: parent !== null,
        });
        await db.threads.bulkPut([branch('family', null, 'b'), branch('branch', 'family', 'b'), branch('elsewhere', 'family', 'a')]);
        expect(await moveChatToProject(scope(), 'family', null)).toBe(1);
        expect((await db.threads.get('branch'))?.project_id).toBeNull();
        expect((await db.threads.get('elsewhere'))?.project_id).toBe('a');
        expect(await moveChatToProject(scope(), 'family', 'b')).toBe(2);
        expect((await db.threads.get('elsewhere'))?.project_id).toBe('b');
    });

    // Newer clients may add top-level fields. An older client's edit keeps them, and it
    // refuses to overwrite a record in a format it cannot read.
    it('keeps fields a newer OR3 version stored and refuses to overwrite an unreadable record', async () => {
        const first = await saveProjectSettings(scope(), 'a', { ...defaultProjectSettings(), instructions: 'Base' }, null);
        await db.posts.put({ ...first, content: JSON.stringify({ ...JSON.parse(first.content), future_setting: { mode: 'kept' } }) });
        const stored = (await db.posts.get(projectSettingsId('a')))!;
        const saved = await saveProjectSettings(scope(), 'a', { ...(await readProjectWorkspace(db, 'a')).settings, instructions: 'Edited' }, stored);
        expect(JSON.parse(saved.content)).toMatchObject({ instructions: 'Edited', future_setting: { mode: 'kept' } });
        await db.posts.put({ ...saved, content: JSON.stringify({ ...JSON.parse(saved.content), version: 2 }) });
        await expect(saveProjectSettings(scope(), 'a', defaultProjectSettings(), (await db.posts.get(projectSettingsId('a')))!))
            .rejects.toThrow(/newer OR3 version/);
    });

    // Failure inventory: parallel source additions or replacement collisions must
    // not create conflicting bindings; unavailable evidence must not lock a user
    // out of restricting context or correcting an existing explicit memory.
    it('rejects duplicate bindings atomically and permits disabling an unavailable source', async () => {
        await db.posts.put({
            id: 'doc',
            title: 'Brief',
            postType: 'doc',
            content: '{}',
            meta: '',
            file_hashes: '[]',
            clock: 0,
            created_at: 1,
            updated_at: 1,
            deleted: false,
        });
        const value = {
            item_id: 'doc',
            kind: 'document' as const,
            title: 'Brief',
            mode: 'always' as const,
            current_revision_id: 'r1',
            revisions: [
                {
                    id: 'r1',
                    status: 'ready' as const,
                    coverage: 'full' as const,
                    created_at: 1,
                },
            ],
        };
        const results = await Promise.allSettled([
            saveProjectSource(scope(), 'a', value, 'binding-one'),
            saveProjectSource(scope(), 'a', value, 'binding-two'),
        ]);
        expect(
            results.filter((result) => result.status === 'fulfilled'),
        ).toHaveLength(1);
        const binding = (await readProjectWorkspace(db, 'a')).sources[0]!;
        await saveProjectSource(
            scope(),
            'a',
            binding.value,
            binding.row.id,
            binding.row.clock,
        );
        expect((await db.projects.get('a'))?.data).toHaveLength(1);
        const current = (await readProjectWorkspace(db, 'a')).sources[0]!;
        await db.posts.update('doc', { deleted: true });
        await saveProjectSource(
            scope(),
            'a',
            { ...current.value, mode: 'off' },
            current.row.id,
            current.row.clock,
        );
        const disabled = (await readProjectWorkspace(db, 'a')).sources[0]!;
        expect(disabled.value.mode).toBe('off');
        await expect(
            saveProjectSource(
                scope(),
                'a',
                { ...disabled.value, mode: 'always' },
                disabled.row.id,
                disabled.row.clock,
            ),
        ).rejects.toThrow('unavailable');
    });

    // Retrieval must filter summary candidates before walking their provenance;
    // an empty retrieval query has no reason to inspect any historical evidence.
    it.each(['', 'nebula', 'nebula launch propulsion', 'invalid nebula', 'wide nebula'])(
        'bounds continuity evidence reads for query %j',
        async (query) => {
            const ranking = query.includes('propulsion');
            const invalid = query.includes('invalid');
            const wide = query.includes('wide');
            const count = invalid ? 40 : 12;
            const threadRow = (id: string, extra = {}) => ({
                id,
                project_id: 'a',
                title: 'Archived discussion',
                clock: 0,
                created_at: 1,
                updated_at: 1,
                deleted: false,
                status: 'ready' as const,
                forked: false,
                pinned: false,
                ...extra,
            });
            await db.threads.bulkPut([
                threadRow('origin'),
                threadRow('parent'),
                ...Array.from({ length: count }, (_, index) =>
                    threadRow('child-' + index, {
                        summary_message_id: 'summary-' + index,
                        updated_at: ranking ? 20 - index : 1,
                    }),
                ),
            ]);
            await db.messages.bulkPut(
                Array.from({ length: count }, (_, index) => [
                    {
                        id: 'evidence-' + index,
                        thread_id: 'parent',
                        role: 'user' as const,
                        index,
                        clock: 0,
                        created_at: 1,
                        updated_at: 1,
                        deleted: false,
                        data: { content: 'Original decision ' + index },
                    },
                    {
                        id: 'summary-' + index,
                        thread_id: 'child-' + index,
                        role: 'system' as const,
                        index: 0,
                        clock: 0,
                        created_at: 1,
                        updated_at: 1,
                        deleted: false,
                        pending: false,
                        data: {
                            compaction: {
                                version: 1,
                                compaction_id: 'compaction-' + index,
                                source_thread_id: 'parent',
                                anchor_message_id: 'evidence-' + index,
                                anchor_index: index,
                                generated_at: 1,
                                model: 'fixture/model',
                                message_count: 1,
                                prior_message_count: 1,
                                summary_markdown:
                                    wide ? 'Wide nebula candidate' : invalid ? 'Invalid nebula candidate' : ranking && index === 3
                                        ? 'Unrelated archive background. '.repeat(180) + '\nNebula launch propulsion calibration is scheduled for August 2042.'
                                        : ranking && index === 4
                                          ? 'Nebula launch planning reference'
                                          : ranking && index < 3
                                            ? 'Nebula casual reference'
                                            : index === 0
                                        ? 'Nebula launch decision'
                                        : 'Unrelated gardening discussion',
                                landmarks: [],
                                history_scope: {
                                    version: 1,
                                    segments: [
                                        {
                                            thread_id: 'parent',
                                            messages: wide ? Array.from({ length: 1100 }, () => ({ message_id: 'evidence-' + index, clock: 0 })) : [
                                                {
                                                    message_id:
                                                        'evidence-' + index,
                                                    clock: invalid ? 1 : 0,
                                                },
                                            ],
                                        },
                                    ],
                                },
                            },
                        },
                    },
                ]).flat(),
            );
            const reads: string[] = [];
            const get = db.messages.get.bind(db.messages);
            const spy = vi.spyOn(db.messages, 'get').mockImplementation(((
                id: string,
            ) => {
                reads.push(id);
                return get(id);
            }) as typeof db.messages.get);
            try {
                const snapshot = await buildProjectContext(
                    scope(),
                    'origin',
                    query,
                    false,
                );
                expect(
                    snapshot?.receipt.chats?.map((chat) => chat.message_id),
                ).toEqual(invalid || wide ? [] : ranking ? ['summary-3', 'summary-4', 'summary-0'] : query ? ['summary-0'] : []);
                const evidence = reads.filter((id) => id.startsWith('evidence-'));
                if (wide) expect(evidence.length).toBeLessThanOrEqual(1000);
                else if (invalid) expect(evidence.length).toBeLessThanOrEqual(12);
                else expect(evidence).toEqual(ranking ? ['evidence-3', 'evidence-4', 'evidence-0'] : query ? ['evidence-0'] : []);
                if (ranking) {
                    expect(JSON.stringify(snapshot?.messages)).toContain('calibration is scheduled for August 2042');
                    expect(snapshot?.receipt.chats?.[0]?.text).toContain('calibration is scheduled for August 2042');
                    expect(snapshot?.receipt.chats?.every(chat => chat.text.length <= 4000)).toBe(true);
                }
                if (!query) expect(reads).toEqual([]);
            } finally {
                spy.mockRestore();
            }
        },
    );

    // A retry changes extraction state, not the user's chosen current revision.
    // The extraction worker is external transport; source writes/refcounts and
    // catalog persistence below are real Dexie operations.
    it('retries a historical failed extraction without promoting it over a newer revision', async () => {
        vi.stubGlobal('Blob', NodeBlob);
        vi.stubGlobal(
            'Worker',
            class {
                onmessage?: (event: { data: unknown }) => void;
                terminate() {}
                postMessage() {
                    queueMicrotask(() =>
                        this.onmessage?.({
                            data: {
                                ok: true,
                                text: 'Recovered historical content.',
                                partial: false,
                                locations: [],
                            },
                        }),
                    );
                }
            },
        );
        try {
            const oldFile = await createOrRefFile(
                new NodeBlob(['Historical document'], {
                    type: 'text/plain',
                }) as unknown as Blob,
                'old.txt',
            );
            const newFile = await createOrRefFile(
                new NodeBlob(['Current document'], {
                    type: 'text/plain',
                }) as unknown as Blob,
                'new.txt',
            );
            const oldItem = await catalogWorkspaceFile(scope(), oldFile.hash);
            const newItem = await catalogWorkspaceFile(scope(), newFile.hash);
            const source = await saveProjectSource(scope(), 'a', {
                item_id: newItem.post.id,
                kind: 'file',
                title: 'Versioned source',
                mode: 'relevant',
                current_revision_id: 'new',
                revisions: [
                    {
                        id: 'old',
                        item_id: oldItem.post.id,
                        original_hash: oldFile.hash,
                        status: 'failed',
                        coverage: 'none',
                        created_at: 1,
                    },
                    {
                        id: 'new',
                        item_id: newItem.post.id,
                        original_hash: newFile.hash,
                        status: 'ready',
                        coverage: 'full',
                        created_at: 2,
                    },
                ],
            });
            const retried = await processProjectSource(
                scope(),
                'a',
                source,
                'old',
            );
            expect(retried.value).toMatchObject({
                current_revision_id: 'new',
                item_id: newItem.post.id,
            });
            expect(
                retried.value.revisions.find(
                    (revision) => revision.id === 'old',
                ),
            ).toMatchObject({
                status: 'ready',
                coverage: 'full',
                text_hash: expect.any(String),
            });
            expect(
                (await readProjectWorkspace(db, 'a')).sources[0]?.value
                    .current_revision_id,
            ).toBe('new');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('allows correcting historical memory but refuses rebinding it to foreign evidence', async () => {
        await db.threads.bulkPut(
            ['a', 'b'].map((owner) => threadRow({ id: 'evidence-' + owner, project_id: owner })),
        );
        const memory = await saveProjectMemory(scope(), 'a', {
            text: 'Old fact',
            source_thread_id: 'evidence-a',
        });
        await db.threads.update('evidence-a', { deleted: true });
        const edited = await saveProjectMemory(
            scope(),
            'a',
            {
                ...memory.value,
                text: 'Corrected fact',
            },
            memory.row.id,
            memory.row.clock,
        );
        expect(edited.value.text).toBe('Corrected fact');
        await expect(
            saveProjectMemory(
                scope(),
                'a',
                {
                    ...edited.value,
                    source_thread_id: 'evidence-b',
                },
                edited.row.id,
                edited.row.clock,
            ),
        ).rejects.toThrow(/another project|evidence/i);
    });

    it('retains old revision originals and rolls back a missing replacement', async () => {
        const one = 'sha256:' + '1'.repeat(64),
            two = 'sha256:' + '2'.repeat(64),
            missing = 'sha256:' + '3'.repeat(64);
        for (const [name, hash] of [
            ['one', one],
            ['two', two],
            ['missing', missing],
        ]) {
            if (name !== 'missing')
                await db.file_meta.put({
                    hash: hash!,
                    name: name!,
                    mime_type: 'text/plain',
                    kind: 'file',
                    size_bytes: 1,
                    ref_count: 0,
                    clock: 0,
                    created_at: 1,
                    updated_at: 1,
                    deleted: false,
                });
            await db.posts.put({
                id: 'file-' + name,
                title: name!,
                postType: 'or3:file',
                content: '',
                meta: '',
                file_hashes: JSON.stringify([hash]),
                clock: 0,
                created_at: 1,
                updated_at: 1,
                deleted: false,
            });
        }
        const first = await saveProjectSource(scope(), 'a', {
            item_id: 'file-one',
            kind: 'file',
            title: 'Brief',
            mode: 'always',
            revisions: [
                {
                    id: 'r1',
                    original_hash: one,
                    status: 'ready',
                    coverage: 'full',
                    created_at: 1,
                },
            ],
            current_revision_id: 'r1',
        });
        const second = await saveProjectSource(
            scope(),
            'a',
            {
                ...first.value,
                item_id: 'file-two',
                revisions: [
                    ...first.value.revisions,
                    {
                        id: 'r2',
                        original_hash: two,
                        status: 'ready',
                        coverage: 'full',
                        created_at: 2,
                    },
                ],
                current_revision_id: 'r2',
            },
            first.row.id,
            first.row.clock,
        );
        expect((await db.file_meta.get(one))?.ref_count).toBe(1);
        expect((await db.file_meta.get(two))?.ref_count).toBe(1);
        await expect(
            saveProjectSource(
                scope(),
                'a',
                {
                    ...second.value,
                    item_id: 'file-missing',
                    revisions: [
                        ...second.value.revisions,
                        {
                            id: 'r3',
                            original_hash: missing,
                            status: 'ready',
                            coverage: 'full',
                            created_at: 3,
                        },
                    ],
                    current_revision_id: 'r3',
                },
                second.row.id,
                second.row.clock,
            ),
        ).rejects.toThrow(/unavailable|missing/i);
        expect(
            (await readProjectWorkspace(db, 'a')).sources[0]?.value
                .current_revision_id,
        ).toBe('r2');
    });
});

// Classification failure inventory: save latency, unavailable/malformed provider,
// stale edits/deletion/evidence/ownership/access, cross-chat leakage, oversized
// state, deadline/retry behavior. Real Dexie + actual SDK own these contracts;
// Chrome journeys own the absence of taxonomy controls and usable save forms.
describe('nonblocking project memory classification', () => {
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); useUserApiKey().clearKey(); });
    async function start(sourceText = 'We chose SQLite.') {
        vi.spyOn(projectContext, 'captureProjectOperation').mockImplementation(() => scope());
        useUserApiKey().setKey('sk-or-classification-fixture');
        await db.threads.put(threadRow({ id: 'memory-chat', project_id: 'a', clock: 1 }));
        await db.messages.put({ id: 'memory-source', thread_id: 'memory-chat', index: 0, role: 'user',
            data: { content: [{ type: 'text', text: sourceText },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,image-fixture' } }] },
            deleted: false, clock: 1, created_at: 1, updated_at: 1 });
        let reply!: (response: Response) => void;
        let dispatchedRequest!: Request;
        let requested!: (body: Record<string, any>) => void;
        const request = new Promise<Record<string, any>>(resolve => { requested = resolve; });
        const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const req = input instanceof Request ? input : new Request(input, init);
            expect(req.url).toBe('https://openrouter.ai/api/alpha/decisions');
            dispatchedRequest = req;
            requested(await req.json());
            return await new Promise<Response>(resolve => { reply = resolve; });
        });
        vi.stubGlobal('fetch', fetcher);
        const saved = await saveClassifiedProjectMemory(scope(), 'a', { text: 'Use SQLite.',
            source_thread_id: 'memory-chat', source_message_id: 'memory-source' });
        const body = await request;
        const finish = (answer: unknown = { type: 'choice', choice: 'decision',
            probabilities: { fact: 0.01, decision: 0.98, uncertain: 0.01 } }, model = 'typesafe/jev-1.14') => reply(new Response(JSON.stringify({
                model, answers: { memory_kind: answer },
                usage: { input_tokens: 30, output_tokens: 0, cost: 0.000003 },
            }), { headers: { 'Content-Type': 'application/json' } }));
        return { saved, body, fetcher, finish, get dispatchedSignal() { return dispatchedRequest.signal; },
            fail: () => reply(new Response('Provider unavailable', { status: 503 })) };
    }
    it('classifies a saved reference with timer-backed preparation and notification hooks', async () => {
        const { saved, finish } = await start();
        hookActions.mockImplementation(async name => {
            if (name.startsWith('db.posts.upsert:action:')) await new Promise(resolve => setTimeout(resolve, 10));
        });
        finish();
        await vi.waitFor(async () => expect(JSON.parse((await db.posts.get(saved.row.id))!.content).kind).toBe('decision'));
    });
    it('retains the manual reference when preparation changes its classification evidence', async () => {
        const { saved, finish } = await start();
        let prepared = false;
        hookActions.mockImplementation(async name => {
            if (name === 'db.posts.upsert:action:before') {
                await db.messages.update('memory-source', { data: { content: 'SQLite was rejected.' }, clock: 2 });
                prepared = true;
            }
        });
        finish();
        await vi.waitFor(() => expect(prepared).toBe(true));
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(await db.posts.get(saved.row.id)).toEqual(saved.row);
    });
    it.each(['~typesafe/jev-latest', 'typesafe/jev-latest', 'typesafe/jev-1.14', 'typesafe/jev-1.14-20261014'])(
        'saves immediately, bounds owning-chat context, then accepts resolved model %s', async model => {
        const { saved, body, finish } = await start();
        expect(JSON.parse((await db.posts.get(saved.row.id))!.content).kind).toBe('fact');
        expect(JSON.stringify(body.state)).toContain('We chose SQLite.');
        expect(JSON.stringify(body.state)).not.toContain('image-fixture');
        expect(new TextEncoder().encode(JSON.stringify(body.state)).length).toBeLessThanOrEqual(240 * 1024);
        finish(undefined, model);
        await vi.waitFor(async () => expect(JSON.parse((await db.posts.get(saved.row.id))!.content)).toMatchObject({
            text: 'Use SQLite.', kind: 'decision', source_message_id: 'memory-source' }));
    });
    it('classifies a saved memory with a long complete source message', async () => {
        const text = 'Project background. '.repeat(10000) + 'We chose SQLite.';
        const { saved, body, finish } = await start(text);
        expect(body.state.messages[0].text).toBe(text);
        finish();
        await vi.waitFor(async () => expect(JSON.parse((await db.posts.get(saved.row.id))!.content).kind).toBe('decision'));
    });
    it.each(['edit', 'delete', 'move', 'evidence', 'revoke', 'project-delete', 'credentials', 'exclude', 'evidence-revision'] as const)(
        'discards a classification after %s', async change => {
            const { saved, finish } = await start();
            if (change === 'edit') await saveProjectMemory(scope(), 'a', { text: 'Use Postgres.' }, saved.row.id, saved.row.clock);
            if (change === 'delete') await db.posts.update(saved.row.id, { deleted: true, clock: saved.row.clock + 1 });
            if (change === 'move') await moveChatToProject(scope(), 'memory-chat', 'b');
            if (change === 'evidence-revision') await db.messages.update('memory-source', { hlc: 'newer-peer-revision', data: { content: 'Rejected SQLite.' } });
            if (change === 'evidence') await db.messages.update('memory-source', { clock: 2, data: { content: 'Rejected SQLite.' } });
            if (change === 'project-delete') await db.projects.update('a', { deleted: true, clock: 1 });
            if (change === 'revoke') revoked = true;
            if (change === 'credentials') useUserApiKey().clearKey();
            if (change === 'exclude') await saveProjectSettings(scope(), 'a', { ...defaultProjectSettings(), excluded_chat_ids: ['memory-chat'] }, null);
            const before = await db.posts.get(saved.row.id);
            finish();
            // Let the response and expected-clock transaction settle; no metadata write is permitted.
            await new Promise(resolve => setTimeout(resolve, 100));
            expect(await db.posts.get(saved.row.id)).toEqual(before);
        });
    it.each(['attacker/model', 'typesafe/jev-1.14-other', 'typesafe/jev-1.14-20261014-extra'])(
        'refuses unrelated resolved model %s', async model => {
            const { saved, finish } = await start();
            const before = await db.posts.get(saved.row.id);
            finish(undefined, model);
            await new Promise(resolve => setTimeout(resolve, 100));
            expect(await db.posts.get(saved.row.id)).toEqual(before);
        });
    it.each([
        { type: 'choice', choice: 'uncertain', probabilities: { fact: 0.01, decision: 0.01, uncertain: 0.98 } },
        { type: 'choice', choice: 'decision' },
        { type: 'choice', choice: 'decision', probabilities: { fact: 0.3, decision: 0.6, uncertain: 0.1 } },
        { type: 'choice', choice: 'decision', probabilities: { fact: -1, decision: 2, uncertain: 0 } },
    ])('retains saved reference text on uncertain or invalid results %#', async answer => {
        const { saved, finish } = await start(); const before = await db.posts.get(saved.row.id);
        finish(answer); await new Promise(resolve => setTimeout(resolve, 100));
        expect(await db.posts.get(saved.row.id)).toEqual(before);
    });
    it('aborts after the deadline and refuses a late successful response', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const pending = await start();
            const before = await db.posts.get(pending.saved.row.id);
            await vi.advanceTimersByTimeAsync(10000);
            expect(pending.dispatchedSignal.aborted).toBe(true);
            pending.finish();
            await vi.advanceTimersByTimeAsync(100);
            expect(await db.posts.get(pending.saved.row.id)).toEqual(before);
            expect(pending.fetcher).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });
    it('keeps a saved reference after provider failure without retries', async () => {
        const pending = await start(); const before = await db.posts.get(pending.saved.row.id);
        pending.fail(); await new Promise(resolve => setTimeout(resolve, 100));
        expect(await db.posts.get(pending.saved.row.id)).toEqual(before);
        expect(pending.fetcher).toHaveBeenCalledTimes(1);
    });
    it('keeps an explicit save and skips inference when source text exceeds the bound', async () => {
        vi.spyOn(projectContext, 'captureProjectOperation').mockImplementation(() => scope());
        useUserApiKey().setKey('sk-or-classification-fixture');
        await db.threads.put(threadRow({ id: 'oversized-chat', project_id: 'a', clock: 1 }));
        await db.messages.put({ id: 'oversized-source', thread_id: 'oversized-chat', index: 0, role: 'user',
            data: { content: 'x'.repeat(240 * 1024) }, deleted: false, clock: 1, created_at: 1, updated_at: 1 });
        const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
        const saved = await saveClassifiedProjectMemory(scope(), 'a', { text: 'We chose SQLite.',
            source_thread_id: 'oversized-chat', source_message_id: 'oversized-source' });
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(JSON.parse((await db.posts.get(saved.row.id))!.content)).toMatchObject({ text: 'We chose SQLite.', kind: 'fact' });
        expect(fetcher).not.toHaveBeenCalled();
    });
    it('persists without credentials and does not start an inference', async () => {
        vi.spyOn(projectContext, 'captureProjectOperation').mockImplementation(() => scope());
        useUserApiKey().clearKey(); const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
        const saved = await saveClassifiedProjectMemory(scope(), 'a', { text: 'Uncategorized reference.' });
        expect(JSON.parse((await db.posts.get(saved.row.id))!.content).text).toBe('Uncategorized reference.');
        await new Promise(resolve => setTimeout(resolve, 50)); expect(fetcher).not.toHaveBeenCalled();
    });
});

// Automatic capture failures considered before implementation: unsupported assistant
// proposals, repeated batches/deleted memories, stale evidence/owners/permissions,
// exclusions, and offline inference. This owner checks the actual Dexie commit;
// browser journeys separately check that the completion hook never blocks send.
describe('automatic project memory capture', () => {
    const seed = async () => {
        await db.kv.clear();
        await db.threads.put(threadRow({ id: 'auto-chat', project_id: 'a', clock: 1 }));
        await db.messages.bulkPut([
            { id: 'auto-user', thread_id: 'auto-chat', index: 0, role: 'user',
                data: { content: 'We have chosen SQLite for this project.' }, clock: 1,
                created_at: 1, updated_at: 1, deleted: false, pending: false },
            { id: 'auto-assistant', thread_id: 'auto-chat', index: 1, role: 'assistant',
                data: { content: 'Understood.', generation_state: 'complete' }, clock: 1,
                created_at: 1, updated_at: 1, deleted: false, pending: false },
        ]);
        useUserApiKey().setKey('sk-or-automatic-fixture');
    };
    const candidate = { text: 'This project uses SQLite.', kind: 'decision',
        source_message_id: 'auto-user', source_quote: 'We have chosen SQLite for this project.', replace_id: null };
    const reply = (memories = [candidate]) => new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ memories }) } }],
    }), { status: 200 });
    const gate = (save = 0.99) => new Response(JSON.stringify({ model: 'typesafe/jev-1.14',
        answers: { worth_saving: { type: 'choice', choice: 'save',
            probabilities: { save, skip: (1 - save) / 2, uncertain: (1 - save) / 2 } } },
        usage: { cost: 0.00001 } }), { status: 200 });
    afterEach(() => vi.unstubAllGlobals());
    it('ranks repeated substrings and keeps the first tied references at the top-20 cutoff', async () => {
        await seed();
        await db.messages.update('auto-user', { data: { content: 'SQLite and CAFÉTERIA' } });
        const manual = await saveProjectMemory(scope(), 'a', { text: 'SQLite' }, 'manual');
        const ties = Array.from({ length: 20 }, (_, i) => ({
            ...manual.row, id: 'tie-' + (100 + i), content: JSON.stringify({ text: 'an an ' + i }),
        }));
        await db.posts.bulkPut(ties);
        await saveProjectMemory(scope(), 'a', { text: 'CAFÉ café', origin: 'automatic' }, 'live');
        await saveProjectMemory(scope(), 'a', { text: 'SQL sql SQL', origin: 'automatic' }, 'past');
        await db.posts.update('past', { deleted: true });
        const fetcher = vi.fn().mockResolvedValueOnce(gate(0.1));
        vi.stubGlobal('fetch', fetcher);
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        expect(JSON.parse(fetcher.mock.calls[0]![1].body).state.existing).toEqual([
            { id: 'past', text: 'SQL sql SQL', replaceable: false },
            { id: 'live', text: 'CAFÉ café', replaceable: true },
            { id: 'manual', text: 'SQLite', replaceable: false },
            ...ties.slice(0, 17).map(({ id }, i) => ({ id, text: 'an an ' + i, replaceable: false })),
        ]);
    });
    // Deleted history must neither consume live capacity nor poison a commit
    // when another device syncs its tombstones while inference is running.
    it.each(['before', 'during'] as const)('keeps capturing with over 500 dismissed memories synced %s inference', async timing => {
        await seed();
        const saved = await saveProjectMemory(scope(), 'a', { text: 'Dismissed reference.' });
        await db.posts.delete(saved.row.id);
        const addDeleted = () => db.posts.bulkPut(Array.from({ length: 501 }, (_, index) => ({
            ...saved.row, id: 'dismissed-' + index, deleted: true,
        })));
        if (timing === 'before') await addDeleted();
        const fetcher = vi.fn().mockResolvedValueOnce(gate()).mockImplementationOnce(async () => {
            if (timing === 'during') await addDeleted();
            return reply();
        });
        vi.stubGlobal('fetch', fetcher);
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        expect((await readProjectWorkspace(db, 'a')).memories.map(memory => memory.value.text)).toEqual([candidate.text]);
        expect(await db.kv.where('name').equals('project-memory-cursor:auto-chat').first()).toBeDefined();
    });
    it.each([[0.79, false], [0.8, true], [0.85, true]] as const)(
        'extracts automatic memory at save probability %s only when the 0.8 gate passes', async (probability, accepted) => {
        await seed();
        const fetcher = vi.fn().mockResolvedValueOnce(gate(probability)).mockResolvedValueOnce(reply());
        vi.stubGlobal('fetch', fetcher);
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        expect(fetcher).toHaveBeenCalledTimes(accepted ? 2 : 1);
        expect((await readProjectWorkspace(db, 'a')).memories).toHaveLength(accepted ? 1 : 0);
    });
    // A healthy cold gate can exceed three seconds. Instant-response fixtures
    // miss the observed Chrome failure: no memory or cursor is ever committed.
    it('saves grounded automatic memory after a slow successful gate', async () => {
        await seed();
        const fetcher = vi.fn()
            .mockImplementationOnce((_url: string, options: RequestInit) => new Promise<Response>((resolve, reject) => {
                const signal = options.signal!;
                const timer = setTimeout(() => {
                    signal.removeEventListener('abort', abort);
                    resolve(gate());
                }, 3500);
                const abort = () => {
                    clearTimeout(timer);
                    reject(signal.reason);
                };
                signal.addEventListener('abort', abort, { once: true });
            }))
            .mockResolvedValueOnce(reply());
        vi.stubGlobal('fetch', fetcher);
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        expect((await readProjectWorkspace(db, 'a')).memories[0]?.value.text).toBe(candidate.text);
        expect(await db.kv.where('name').equals('project-memory-cursor:auto-chat').first()).toBeDefined();
    }, 10000);
    // Browser hooks can await a task (search indexing, plugin notifications).
    // The memory and cursor must still commit together, never expire mid-write.
    it('commits automatic memory and its cursor when write hooks yield to the browser', async () => {
        await seed();
        hookActions.mockImplementation(async (name) => {
            if (name === 'db.posts.upsert:action:before' || name === 'db.kv.upsertByName:action:after')
                await new Promise(resolve => setTimeout(resolve, 10));
        });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(gate()).mockResolvedValueOnce(reply()));
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        expect((await readProjectWorkspace(db, 'a')).memories[0]?.value.text).toBe(candidate.text);
        expect(JSON.parse((await db.kv.where('name').equals('project-memory-cursor:auto-chat').first())!.value!))
            .toEqual({ projectId: 'a', index: 1 });
    });
    it('sends project context and long complete messages to both the automatic gate and extraction', async () => {
        await seed();
        await db.projects.update('a', { name: 'Atlas' });
        await saveProjectSettings(scope(), 'a', { ...defaultProjectSettings(), brief: 'Build an accessible team planning app.' }, null);
        const userText = 'Project background. '.repeat(11000) + candidate.source_quote;
        const assistantText = 'Detailed response. '.repeat(1000);
        await db.messages.update('auto-user', { data: { content: userText } });
        await db.messages.update('auto-assistant', { data: { content: assistantText, generation_state: 'complete' } });
        const fetcher = vi.fn().mockResolvedValueOnce(gate()).mockResolvedValueOnce(reply());
        vi.stubGlobal('fetch', fetcher);
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        const gateBody = JSON.parse(fetcher.mock.calls[0]![1].body);
        expect(fetcher.mock.calls[0]![0]).toBe('https://openrouter.ai/api/alpha/decisions');
        expect(gateBody.model).toBe('~typesafe/jev-latest');
        expect(gateBody.state.project).toEqual({ name: 'Atlas', brief: 'Build an accessible team planning app.' });
        expect(gateBody.state.messages.map((message: { text: string }) => message.text)).toEqual([userText, assistantText]);
        const extractionBody = JSON.parse(fetcher.mock.calls[1]![1].body);
        expect(fetcher.mock.calls[1]![0]).toBe('https://openrouter.ai/api/v1/chat/completions');
        expect(extractionBody).toMatchObject({ model: 'deepseek/deepseek-v4.1-flash:nitro', stream: false, max_tokens: 600,
            reasoning: { effort: 'none' }, response_format: { type: 'json_schema', json_schema: { name: 'project_memories', strict: true } } });
        expect(extractionBody.messages[0].content).toContain('Each must have an exact supporting quote from a fresh user message.');
        expect(JSON.parse(extractionBody.messages[1].content)).toEqual(gateBody.state);
        expect((await readProjectWorkspace(db, 'a')).memories[0]?.value.text).toBe(candidate.text);
    });
    it.each(['x'.repeat(240 * 1024), '界'.repeat(90000)])(
        'keeps automatic inference bounded for oversized text %#', async text => {
        await seed();
        await db.messages.update('auto-user', { data: { content: text } });
        const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        expect(fetcher).not.toHaveBeenCalled();
        expect((await readProjectWorkspace(db, 'a')).memories).toHaveLength(0);
    });

    it('commits memory and cursor before timer-backed extension notifications', async () => {
        await seed();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(gate()).mockResolvedValueOnce(reply()));
        let notified = 0;
        hookActions.mockImplementation(async name => {
            if (name === 'db.posts.upsert:action:before') await new Promise(resolve => setTimeout(resolve, 10));
            if (name === 'db.kv.upsertByName:action:after') {
                await new Promise(resolve => setTimeout(resolve, 10));
                expect((await readProjectWorkspace(db, 'a')).memories).toHaveLength(1);
                expect(await db.kv.where('name').equals('project-memory-cursor:auto-chat').first()).toBeDefined();
                notified++;
            }
        });
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        expect(notified).toBe(1);
        expect((await readProjectWorkspace(db, 'a')).memories[0]?.value.text).toBe(candidate.text);
    });
    it.each(['evidence', 'exclusion'] as const)('rejects automatic memory after a preparation hook changes %s', async change => {
        await seed();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(gate()).mockResolvedValueOnce(reply()));
        let changed = false;
        hookActions.mockImplementation(async name => {
            if (name !== 'db.posts.upsert:action:before' || changed) return;
            changed = true;
            if (change === 'evidence') await db.messages.update('auto-user', { data: { content: 'Do not use SQLite.' }, clock: 2 });
            else await saveProjectSettings(scope(), 'a', { ...defaultProjectSettings(), excluded_chat_ids: ['auto-chat'] }, null);
        });
        await expect(captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant')).rejects.toThrow(/evidence|excluded/i);
        expect((await readProjectWorkspace(db, 'a')).memories).toHaveLength(0);
        expect(await db.kv.where('name').equals('project-memory-cursor:auto-chat').first()).toBeUndefined();
    });
    it('keeps a committed capture successful when its cursor observer throws', async () => {
        await seed();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(gate()).mockResolvedValueOnce(reply()));
        hookActions.mockImplementation(async name => {
            if (name === 'db.kv.upsertByName:action:after') throw new Error('Synthetic observer failure');
        });
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        expect((await readProjectWorkspace(db, 'a')).memories).toHaveLength(1);
        expect(await db.kv.where('name').equals('project-memory-cursor:auto-chat').first()).toBeDefined();
    });
    it.each(['duplicate', 'capacity', 'deleted'] as const)('skips preparation hooks for a declined %s capture', async reason => {
        await seed();
        if (reason === 'capacity') {
            for (let i = 0; i < 20; i++) await saveProjectMemory(scope(), 'a', {
                text: 'Existing project fact ' + i, origin: 'automatic',
            }, 'existing-auto-' + i);
        } else if (reason === 'duplicate') {
            await saveProjectMemory(scope(), 'a', { text: candidate.text }, 'existing-manual');
        } else {
            vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(gate()).mockResolvedValueOnce(reply()));
            await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
            const saved = (await readProjectWorkspace(db, 'a')).memories[0]!;
            await db.posts.update(saved.row.id, { deleted: true });
            await db.kv.clear();
        }
        hookActions.mockClear();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(gate()).mockResolvedValueOnce(reply()));
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        expect(hookActions.mock.calls.some(([name]) => name === 'db.posts.upsert:action:before')).toBe(false);
        expect((await readProjectWorkspace(db, 'a')).memories).toHaveLength(reason === 'capacity' ? 20 : reason === 'duplicate' ? 1 : 0);
        expect(await db.kv.where('name').equals('project-memory-cursor:auto-chat').first()).toBeDefined();
    });
    it('saves grounded memory, advances the cursor, and never revives a deleted capture', async () => {
        await seed();
        const fetcher = vi.fn().mockResolvedValueOnce(gate()).mockResolvedValueOnce(reply());
        vi.stubGlobal('fetch', fetcher);
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        const memory = (await readProjectWorkspace(db, 'a')).memories[0]!;
        expect(memory.value).toMatchObject({ text: candidate.text, kind: 'decision', source_message_id: 'auto-user' });
        await db.posts.update(memory.row.id, { deleted: true });
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect((await readProjectWorkspace(db, 'a')).memories).toHaveLength(0);
        expect(await db.kv.where('name').equals('project-memory-cursor:auto-chat').first()).toBeDefined();
    });
    it.each(['owner', 'evidence', 'exclusion', 'revocation', 'name', 'brief'])(
        'rejects a result after %s changes during inference', async change => {
            await seed();
            vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(gate()).mockImplementationOnce(async () => {
                if (change === 'owner') await db.threads.update('auto-chat', { project_id: 'b', clock: 2 });
                if (change === 'evidence') await db.messages.update('auto-user', { data: { content: 'Do not use SQLite.' }, clock: 2 });
                if (change === 'exclusion') await saveProjectSettings(scope(), 'a', { ...defaultProjectSettings(), excluded_chat_ids: ['auto-chat'] }, null);
                if (change === 'revocation') revoked = true;
                if (change === 'name') await db.projects.update('a', { name: 'Changed project' });
                if (change === 'brief') await saveProjectSettings(scope(), 'a', { ...defaultProjectSettings(), brief: 'Changed project scope.' }, null);
                return reply();
            }));
            await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant').catch(() => {});
            expect(await db.posts.where('postType').equals('or3:project-memory').count()).toBe(0);
        });
    // Admission failures considered before implementation: two tabs finishing one
    // turn both reach the model; a crashed or failed holder keeps the batch locked;
    // an inference failure vanishes in production; expected invalidations (stale
    // evidence, revoked scope) are reported as failures.
    describe('batch admission and outcomes', () => {
        const fakeLocks = () => {
            const held = new Set<string>();
            vi.stubGlobal('navigator', { locks: {
                request: async (name: string, _options: unknown, run: (lock: object | null) => Promise<unknown>) => {
                    if (held.has(name)) return run(null);
                    held.add(name);
                    try { return await run({ name }); } finally { held.delete(name); }
                } } });
            return held;
        };
        it('dispatches a batch from one tab only and releases the lock afterwards', async () => {
            await seed();
            const held = fakeLocks();
            let answerGate!: () => void;
            const fetcher = vi.fn()
                .mockImplementationOnce(() => new Promise<Response>((resolve) => { answerGate = () => resolve(gate()); }))
                .mockResolvedValueOnce(reply());
            vi.stubGlobal('fetch', fetcher);
            const first = captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
            await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
            await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
            expect(fetcher).toHaveBeenCalledTimes(1);
            answerGate(); await first;
            expect(fetcher).toHaveBeenCalledTimes(2);
            expect((await readProjectWorkspace(db, 'a')).memories).toHaveLength(1);
            expect(held.size).toBe(0);
        });
        it('releases the lock when inference fails so a later batch can run', async () => {
            await seed();
            const held = fakeLocks();
            vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('{}', { status: 503 })));
            await expect(captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant')).rejects.toMatchObject({ status: 503 });
            expect(held.size).toBe(0);
            vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(gate()).mockResolvedValueOnce(reply()));
            await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
            expect((await readProjectWorkspace(db, 'a')).memories).toHaveLength(1);
        });
        const completeThroughPlugin = async () => {
            vi.spyOn(projectContext, 'captureProjectOperation').mockImplementation(() => scope());
            const capture = createAutomaticMemoryCapture();
            // Three completions flush the batch immediately instead of waiting for the idle timer.
            for (const assistantId of ['earlier-1', 'earlier-2', 'auto-assistant'])
                capture.notify({ threadId: 'auto-chat', projectId: 'a', workspaceId: 'local', assistantId } as never);
            return capture;
        };
        it('reports an unavailable inference silently with its status and retry delay', async () => {
            await seed();
            vi.mocked(reportError).mockClear();
            const fetcher = vi.fn().mockResolvedValue(new Response('{}', { status: 429, headers: { 'Retry-After': '7' } }));
            vi.stubGlobal('fetch', fetcher);
            const capture = await completeThroughPlugin();
            await vi.waitFor(() => expect(reportError).toHaveBeenCalledTimes(1));
            expect(reportError).toHaveBeenCalledWith(
                expect.objectContaining({ status: 429, retryAfterMs: 7000 }),
                expect.objectContaining({ silent: true, severity: 'warn', tags: { domain: 'memory', op: 'capture' } }));
            expect(await db.kv.where('name').equals('project-memory-cursor:auto-chat').first()).toBeUndefined();
            capture.dispose();
        });
        it.each(['evidence', 'revocation'])('does not report %s changes during inference as a failure', async (change) => {
            await seed();
            vi.mocked(reportError).mockClear();
            const fetcher = vi.fn().mockResolvedValueOnce(gate()).mockImplementationOnce(async () => {
                if (change === 'evidence') await db.messages.update('auto-user', { data: { content: 'Do not use SQLite.' }, clock: 2 });
                else revoked = true;
                return reply();
            });
            vi.stubGlobal('fetch', fetcher);
            const capture = await completeThroughPlugin();
            await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(reportError).not.toHaveBeenCalled();
            capture.dispose();
        });
    });
    it('discards assistant-only evidence and makes no extraction call after a skip', async () => {
        await seed();
        const fetcher = vi.fn().mockResolvedValueOnce(gate()).mockResolvedValueOnce(reply([
            { ...candidate, source_message_id: 'auto-assistant', source_quote: 'Understood.' },
        ]));
        vi.stubGlobal('fetch', fetcher);
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        expect((await readProjectWorkspace(db, 'a')).memories).toHaveLength(0);
        await db.kv.clear();
        fetcher.mockReset().mockResolvedValue(new Response(JSON.stringify({
            model: 'typesafe/jev-1.14', answers: { worth_saving: { type: 'choice', choice: 'skip',
                probabilities: { save: 0.01, skip: 0.98, uncertain: 0.01 } } },
        })));
        await captureAutomaticMemories(scope(), 'a', 'auto-chat', 'auto-assistant');
        expect(fetcher).toHaveBeenCalledTimes(1);
    });
});

// Auto memories must not become an unbounded required prompt prefix.
describe('automatic memory retrieval budget', () => {
    it('includes at most four matching automatic memories and preserves explicit memory', async () => {
        await db.threads.bulkPut(['recall', 'stale-source'].map(id =>
            threadRow({ id, project_id: 'a', clock: 1 })));
        for (let i = 0; i < 10; i++) await saveProjectMemory(scope(), 'a', {
            text: 'Database constraint ' + i, origin: 'automatic', source_thread_id: 'recall' }, 'auto-recall-' + i);
        await saveProjectMemory(scope(), 'a', { text: 'Database constraints', origin: 'automatic',
            source_thread_id: 'stale-source' }, 'stale-best-match');
        await db.threads.update('stale-source', { deleted: true });
        await saveProjectMemory(scope(), 'a', { text: 'Explicit project reference.' }, 'manual-recall');
        const matching = await buildProjectContext(scope(), 'recall', 'database constraints', false);
        expect(matching!.receipt.memories).toHaveLength(5);
        expect(matching!.receipt.memories.some(m => m.id === 'manual-recall')).toBe(true);
        expect(matching!.receipt.memories.some(m => m.id === 'stale-best-match')).toBe(false);
        const unrelated = await buildProjectContext(scope(), 'recall', 'apples and nutrition', false);
        expect(unrelated!.receipt.memories.map(m => m.id)).toEqual(['manual-recall']);
    });
});

// Regression contracts: committed automatic memories must respect later evidence
// exclusion/ownership/deletion; project documents and knowledge commit together;
// the displayed brief, request brief and project description must agree.
describe('project review regressions', () => {
    it('reads all pages of a member document without Knowledge and revokes access if removed or turned off', async () => {
        const threadId = 'reader';
        const item = { kind: 'document' as const, id: 'legacy-chapter' };
        await db.threads.put(threadRow({ id: threadId, project_id: 'a', clock: 1 }));
        await db.posts.put({ id: item.id, title: 'Chapter Four', postType: 'doc', deleted: false,
            content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [
                { type: 'text', text: 'The chapter text. '.repeat(1200) + 'The final sentence.' },
            ] }] }), clock: 1, created_at: 1, updated_at: 1 });
        const entries = [{ id: item.id, kind: 'doc' }];
        await db.projects.update('a', { data: entries });
        expect((await readProjectWorkspace(db, 'a')).sources).toHaveLength(0);

        const { workspaceRead } = await import('~/utils/chat/workspace-items');
        const readPage = async (continuation?: string) => {
            await assertProjectToolAllowed(scope(), threadId, 'workspace_read', { item, continuation });
            const page = await workspaceRead(scope(), item, continuation);
            await expect(filterProjectToolResult(scope(), threadId, 'a', 'workspace_read', JSON.stringify(page)))
                .resolves.toBe(JSON.stringify(page));
            return page;
        };
        const first = await readPage();
        expect(first.coverage).toBe('partial');
        let page = first;
        while (page.continuation) page = await readPage(page.continuation);
        expect(page.content).toContain('The final sentence.');

        await db.projects.update('a', { data: [] });
        await expect(readPage()).rejects.toThrow(/outside the permitted project/);
        await expect(filterProjectToolResult(scope(), threadId, 'a', 'workspace_read', JSON.stringify(first)))
            .rejects.toThrow(/no longer available/);

        await db.projects.update('a', { data: entries });
        const { addProjectDocument } = await import('~/utils/projects/source-intake');
        const source = await addProjectDocument(scope(), 'a', item.id);
        await saveProjectSource(scope(), 'a', { ...source.value, mode: 'off' }, source.row.id, source.row);
        await expect(readPage()).rejects.toThrow(/outside the permitted project/);
    });

    it.each(['excluded', 'moved', 'deleted', 'message-deleted'] as const)(
        'stops recalling automatic evidence after it is %s while retaining manual memory', async change => {
            await db.threads.bulkPut(['evidence', 'consumer'].map(id => threadRow({ id, project_id: 'a', clock: 1 })));
            await db.messages.put({ id: 'evidence-message', thread_id: 'evidence', role: 'user', index: 1,
                data: { content: 'Saffron launches Friday.' }, deleted: false, clock: 1, created_at: 1, updated_at: 1 });
            for (const automatic of [true, false]) await saveProjectMemory(scope(), 'a', {
                text: 'Saffron launches Friday.', ...(automatic ? { origin: 'automatic' as const } : {}),
                source_thread_id: 'evidence', source_message_id: 'evidence-message',
            }, automatic ? 'automatic-evidence' : 'manual-evidence');
            expect((await buildProjectContext(scope(), 'consumer', 'Saffron', false))!.receipt.memories).toHaveLength(2);
            if (change === 'excluded') await saveProjectSettings(scope(), 'a', { ...defaultProjectSettings(), excluded_chat_ids: ['evidence'] }, null);
            if (change === 'moved') await moveChatToProject(scope(), 'evidence', 'b');
            if (change === 'deleted') await db.threads.update('evidence', { deleted: true });
            if (change === 'message-deleted') await db.messages.update('evidence-message', { deleted: true });
            for (const purpose of ['turn', 'handoff'] as const) {
                const context = await buildProjectContext(scope(), 'consumer', 'Saffron', false, 'a', purpose);
                expect(context!.receipt.memories.map(memory => memory.id)).toEqual(['manual-evidence']);
            }
        },
    );
    it.each(['sidebar', 'tool'] as const)('makes %s-created project documents readable and rolls back a refused binding', async entry => {
        await db.threads.put(threadRow({ id: 'doc-chat', project_id: 'a', clock: 1 }));
        const create = async (requestId: string) => {
            if (entry === 'sidebar') return (await useProjectsCrud().createDocumentEntry('a'))!.id;
            const { createWorkspaceDocument } = await import('~/utils/chat/workspace-document-create');
            const { workspaceRevision } = await import('~/utils/chat/workspace-items');
            const result = JSON.parse(await createWorkspaceDocument({ title: 'Project output',
                content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Saffron output' }] }] },
                project: { id: 'a', revision: await workspaceRevision((await db.projects.get('a'))!) },
            }, { subject: null, workspaceId: 'local', threadId: 'doc-chat', messageId: null,
                callId: requestId, requestId, abortSignal: new AbortController().signal }));
            return result.source.id as string;
        };
        const id = await create('readable-document');
        await expect(assertProjectToolAllowed(scope(), 'doc-chat', 'workspace_read', { item: { kind: 'document', id } })).resolves.toBeUndefined();
        const workspace = await readProjectWorkspace(db, 'a');
        expect(workspace.sources.map(source => [source.value.item_id, source.value.mode])).toEqual([[id, 'relevant']]);
        // A project source must follow local or synced document renames without
        // rewriting its stored revision, context mode, or unknown metadata.
        await db.posts.update(id, { title: 'Renamed project output' });
        const renamed = (await readProjectWorkspace(db, 'a')).sources[0]!;
        expect(renamed.value.title).toBe('Renamed project output');
        expect(renamed.value.revisions).toEqual(workspace.sources[0]!.value.revisions);
        expect(renamed.row).toEqual(workspace.sources[0]!.row);
        const before = await db.projects.get('a');
        const docs = await db.posts.where('postType').equals('doc').count();
        hookActions.mockImplementation(async (name, payload) => {
            if (name === 'db.posts.upsert:action:before' && (payload as any)?.entity?.postType === 'or3:project-source') throw new Error('Binding refused');
        });
        await expect(create('refused-document')).rejects.toThrow('Binding refused');
        expect(await db.posts.where('postType').equals('doc').count()).toBe(docs);
        expect(await db.projects.get('a')).toEqual(before);
    });
    it('keeps creation, request context, edits and clearing on the same brief', async () => {
        const id = await useProjectsCrud().createProject({ name: 'Brief project', description: 'Initial brief' });
        await db.threads.put(threadRow({ id: 'brief-chat', project_id: id, clock: 1 }));
        expect((await buildProjectContext(scope(), 'brief-chat', 'brief', false))!.receipt.brief).toBe('Initial brief');
        for (const brief of ['Revised brief', '']) {
            const state = await readProjectWorkspace(db, id);
            await saveProjectSettings(scope(), id, { ...state.settings, brief }, state.settingsRow ?? null);
            expect((await db.projects.get(id))!.description ?? '').toBe(brief);
            expect((await buildProjectContext(scope(), 'brief-chat', 'brief', false))!.receipt.brief).toBe(brief);
        }
    });
});
