import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestHooks } from './fixtures/hooks';
import { posts, workspace } from './fixtures/posts';
import * as util from '../util';
import { createDocument, updateDocument, type DocumentRow } from '../documents';

vi.mock('../client', () => import('./fixtures/posts'));

vi.mock('~/utils/errors', () => ({
    reportError: vi.fn(),
    err: vi.fn((_code: string, _message: string, meta: any) => meta),
}));

let hookEngine: ReturnType<typeof installTestHooks>;

beforeEach(() => {
    hookEngine = installTestHooks();
    posts.rows.clear();
    workspace.generation = 0;
    let idCounter = 0;
    vi.spyOn(util, 'newId').mockImplementation(() => `doc-${++idCounter}`);
    vi.spyOn(util, 'nowSec').mockReturnValue(1000);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('document hooks integration', () => {
    it('createDocument applies title filter and fires hooks in order', async () => {
        const events: string[] = [];
        const contexts: any[] = [];

        const offTitle = hookEngine.on(
            'db.documents.title:filter',
            (title, ctx) => {
                events.push(`title:${ctx.phase}`);
                contexts.push({ title, ctx });
                return title.toUpperCase();
            }
        );

        const offLower = hookEngine.on('db.documents.title:filter', (title, context) => {
            events.push(`title-lower:${context.phase}`);
            return title.toLowerCase();
        }, { priority: 5 });

        hookEngine.addFilter(
            'db.documents.create:filter:input',
            (row) => {
                events.push('create:filter');
                expect(row.title).toBe('HELLO WORLD');
                row.content = JSON.stringify({
                    type: 'doc',
                    content: [{ type: 'paragraph', content: [] }],
                });
                return row;
            }
        );

        hookEngine.addAction('db.documents.create:action:before', () => {
            events.push('create:before');
        });

        hookEngine.addAction('db.documents.create:action:after', () => {
            events.push('create:after');
        });

        const document = await createDocument({
            title: '  hello world  ',
            content: { type: 'doc', content: [] },
        });

        expect(document.title).toBe('HELLO WORLD');
        expect(document.content).toEqual({
            type: 'doc',
            content: [{ type: 'paragraph', content: [] }],
        });

        expect(events).toEqual([
            'title-lower:create',
            'title:create',
            'create:filter',
            'create:before',
            'create:after',
        ]);

        expect(contexts).toHaveLength(1);
        expect(contexts[0]!.ctx.id).toBe(document.id);
        expect(contexts[0]!.ctx.phase).toBe('create');

        const stored = (await posts.get(document.id)) as DocumentRow;
        expect(stored.title).toBe('HELLO WORLD');
        expect(JSON.parse(stored.content)).toEqual({
            type: 'doc',
            content: [{ type: 'paragraph', content: [] }],
        });

        offTitle();
        offTitle();
        offLower();
        const unfiltered = await updateDocument(document.id, { title: 'After disposal' });
        expect(unfiltered!.title).toBe('After disposal');
    });

    it('updateDocument applies title filter and allows content transform', async () => {
        const existing: DocumentRow = {
            id: 'doc-1',
            title: 'Original Title',
            content: JSON.stringify({ type: 'doc', content: [] }),
            postType: 'doc',
            created_at: 10,
            updated_at: 10,
            deleted: false,
        };
        await posts.put(existing);

        const events: string[] = [];
        const seenContexts: any[] = [];

        hookEngine.addFilter(
            'db.documents.title:filter',
            (title: string, ctx: any) => {
                events.push(`title:${ctx.phase}`);
                seenContexts.push(ctx);
                return `${title}!`.toUpperCase();
            }
        );

        hookEngine.addFilter(
            'db.documents.update:filter:input',
            (payload) => {
                const { existing: prev, updated } = payload;
                events.push('update:filter');
                expect(prev.id).toBe('doc-1');
                expect(updated.title).toBe('PATCHED TITLE!');
                updated.content = JSON.stringify({
                    type: 'doc',
                    content: [
                        {
                            type: 'paragraph',
                            content: [{ type: 'text', text: 'filtered' }],
                        },
                    ],
                });
                return payload;
            }
        );

        hookEngine.addAction(
            'db.documents.update:action:before',
            (row: any) => {
                events.push('update:before');
                const parsed = JSON.parse(row.content);
                expect(parsed.content[0]?.content?.[0]?.text).toBe('filtered');
            }
        );

        hookEngine.addAction('db.documents.update:action:after', () => {
            events.push('update:after');
        });

        const result = await updateDocument('doc-1', {
            title: ' patched title ',
            content: { type: 'doc', content: [] },
        });

        expect(result).toBeDefined();
        expect(result!.title).toBe('PATCHED TITLE!');
        expect(result!.content).toEqual({
            type: 'doc',
            content: [
                {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'filtered' }],
                },
            ],
        });

        expect(events).toEqual([
            'title:update',
            'update:filter',
            'update:before',
            'update:after',
        ]);

        expect(seenContexts).toHaveLength(1);
        expect(seenContexts[0]!.id).toBe('doc-1');
        expect(seenContexts[0]!.existing.id).toBe('doc-1');

        const stored = (await posts.get('doc-1')) as DocumentRow;
        expect(stored.title).toBe('PATCHED TITLE!');
        expect(JSON.parse(stored.content)).toEqual({
            type: 'doc',
            content: [
                {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'filtered' }],
                },
            ],
        });
    });

    it('title filter receives correct context on create', async () => {
        let capturedContext: any = null;

        hookEngine.addFilter(
            'db.documents.title:filter',
            (title: string, ctx: any) => {
                capturedContext = ctx;
                return title;
            }
        );

        const doc = await createDocument({ title: 'Test' });

        expect(capturedContext).toBeDefined();
        expect(capturedContext.phase).toBe('create');
        expect(capturedContext.id).toBe(doc.id);
        expect(capturedContext.rawTitle).toBe('Test');
        expect(capturedContext.existing).toBeUndefined();
    });

    it('title filter receives correct context on update', async () => {
        const existing: DocumentRow = {
            id: 'doc-update',
            title: 'Old',
            content: JSON.stringify({ type: 'doc', content: [] }),
            postType: 'doc',
            created_at: 10,
            updated_at: 10,
            deleted: false,
        };
        await posts.put(existing);

        let capturedContext: any = null;

        hookEngine.addFilter(
            'db.documents.title:filter',
            (title: string, ctx: any) => {
                capturedContext = ctx;
                return title;
            }
        );

        await updateDocument('doc-update', { title: 'New' });

        expect(capturedContext).toBeDefined();
        expect(capturedContext.phase).toBe('update');
        expect(capturedContext.id).toBe('doc-update');
        expect(capturedContext.rawTitle).toBe('New');
        expect(capturedContext.existing).toBeDefined();
        expect(capturedContext.existing.id).toBe('doc-update');
    });
});
