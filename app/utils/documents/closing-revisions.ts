import type { Or3DB } from '~/db/client';
import { createDocumentRevision } from '~/db/document-revisions';
import type { TipTapDocument } from '~/types/database';

interface ClosingRevision {
    title: string;
    content: TipTapDocument;
    write?: ReturnType<typeof createDocumentRevision>;
    displaced?: boolean;
}

// Only retain data, never an unmounted editor, its schema, or its callbacks.
// The same document ID in another workspace cannot acquire these snapshots.
const failed = new WeakMap<Or3DB, Map<string, ClosingRevision[]>>();

const drains = new WeakMap<Or3DB, Map<string, Promise<void>>>();

export async function flushClosingRevisions(
    db: Or3DB, documentId: string, snapshots: ClosingRevision[] = [], durability?: Promise<void>,
) {
    // Register before awaiting the document save. A fast reopen must wait for
    // the closing write to publish any failures before it checks for them.
    const queue = drains.get(db) ?? new Map<string, Promise<void>>();
    drains.set(db, queue);
    const previous = queue.get(documentId);
    const saving = Promise.allSettled([durability]);
    const work = (async () => {
        // The prior caller reports its own error. Its failed versions remain
        // available for this drain, even when this is a reopen with no edits.
        await previous?.catch(() => {});
        const [save] = await saving;
        // A failed live draft stays in the store's separate recovery flow.
        await drain(db, documentId, save.status === 'fulfilled' ? snapshots
            : snapshots.filter(snapshot => snapshot.displaced || snapshot.write));
        if (save.status === 'rejected') throw save.reason;
    })();
    queue.set(documentId, work);
    try {
        await work;
    } finally {
        if (queue.get(documentId) === work) queue.delete(documentId);
    }
}

async function drain(db: Or3DB, documentId: string, snapshots: ClosingRevision[]) {
    const retained = failed.get(db)?.get(documentId);
    if (retained) {
        failed.get(db)?.delete(documentId);
        snapshots = [...retained, ...snapshots];
    }
    const errors: unknown[] = [];
    for (const { title, content, write } of snapshots) {
        const save = () => createDocumentRevision({ documentId, title, content, source: 'auto' }, db);
        try {
            await (write ?? save());
        } catch {
            // Teardown invalidates the live editor's retry timer. Retry once
            // here in order, then allow later snapshots to progress independently.
            try {
                await save();
            } catch (error) {
                const documents = failed.get(db) ?? new Map<string, ClosingRevision[]>();
                const pending = documents.get(documentId) ?? [];
                pending.push({ title, content });
                documents.set(documentId, pending);
                failed.set(db, documents);
                errors.push(error);
            }
        }
    }
    if (errors.length) throw new AggregateError(errors, 'Some History entries are waiting for retry.');
}
