import { describe, expect, it, vi } from 'vitest';
import { workspaceRead } from '../workspace-items';
import { jsonTextPage } from '../workspace-text-page';
import type { WorkspaceOperationScope } from '../workspace-access';

vi.mock('../compaction/history', () => ({
    resolveThreadProjection: async () => ({ messages: [{ id: 'm', role: 'user', content: chat }] }),
}));
vi.mock('../workspace-projects', () => ({ readVisibleWorkspaceProjectEntries: async () => entries }));
vi.mock('~/composables/documents/useDocumentEditorSessions', () => ({ settleWorkspaceDocumentEditors: async () => {} }));
vi.mock('~/db/messages', () => ({}));
vi.mock('~/db/files-util', () => ({}));

const chat = 'a'.repeat(12288 - '[m user] '.length - 3) + '🌊tail';
const entries: string[] = [];
const documentText = 'b'.repeat(5630) + '\n🌊tail';
const post = {
    id: 'd', postType: 'doc', title: 'Document',
    content: JSON.stringify({ type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text: documentText }] },
    ] }),
};
const scope = {
    workspaceId: 'local', assertCurrent() {}, writable: false,
    db: {
        threads: { get: async () => ({ id: 'c' }) },
        projects: { get: async () => ({ id: 'p', name: 'Project', description: chat }) },
        posts: { get: async () => post },
    },
} as unknown as WorkspaceOperationScope;

describe('workspace text pages', () => {
    it('matches escaped JSON widths at both sides of each boundary', () => {
        const encoder = new TextEncoder();
        for (const char of [
            ...Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)),
            '"', '\\', 'a', '\x7f', '\x80', '\u07ff', '\u0800', '\u2028', '\uffff', '🌊', '\ud800', '\udfff',
        ]) {
            const size = encoder.encode(JSON.stringify(char)).length - 2;
            expect(jsonTextPage('x' + char + 'z', 1, size - 1)).toBe('');
            expect(jsonTextPage('x' + char + 'z', 1, size)).toBe(char);
        }
        expect(jsonTextPage('🌊', 1, 5)).toBe('');
        expect(jsonTextPage('🌊', 1, 6)).toBe('\udf0a');
    });

    it('resumes chat at UTF-16 offsets and rejects malformed or stale cursors', async () => {
        const item = { kind: 'chat', id: 'c' } as const;
        const first = await workspaceRead(scope, item);
        const cursor = JSON.parse(first.continuation!) as { offset: number };
        expect(cursor.offset).toBe(12285);
        const resume = (offset: number) => workspaceRead(scope, item, JSON.stringify({ ...cursor, offset }));
        expect((await resume(cursor.offset)).content).toBe('🌊tail');
        expect((await resume(cursor.offset + 1)).content).toBe('\udf0atail');
        for (const offset of [-1, 0.5, chat.length + 100]) await expect(resume(offset)).rejects.toThrow(/changed/);
        await expect(workspaceRead(scope, item, '{')).rejects.toThrow(/Invalid/);
        await expect(workspaceRead(scope, item, JSON.stringify({ ...cursor, revision: 'old' }))).rejects.toThrow(/changed/);
    });

    it('binds project pages to visible membership', async () => {
        const item = { kind: 'project', id: 'p' } as const;
        const first = await workspaceRead(scope, item);
        const last = await workspaceRead(scope, item, first.continuation!);
        expect(first.content + last.content).toBe(JSON.stringify({ description: chat, entries }));
        entries.push('new');
        await expect(workspaceRead(scope, item, first.continuation!)).rejects.toThrow(/changed/);
    });

    it('keeps partial document blocks read-only through the last page', async () => {
        const item = { kind: 'document', id: 'd' } as const;
        const first = await workspaceRead(scope, item);
        const cursor = JSON.parse(first.continuation!) as { offset: number };
        expect(cursor.offset).toBe(5631);
        const last = await workspaceRead(scope, item, first.continuation!);
        for (const page of [first, last]) {
            expect(page).toMatchObject({ blocks: [{ ref: null, partial: true }], selectionEditRequired: true });
        }
        expect(first.content + last.content).toBe(documentText);
        expect(last.continuation).toBeNull();
        await expect(workspaceRead(scope, item, '[]')).rejects.toThrow(/Invalid/);
        await expect(workspaceRead(scope, item, JSON.stringify({ ...cursor, revision: 'old' }))).rejects.toThrow(/changed/);
    });
});
