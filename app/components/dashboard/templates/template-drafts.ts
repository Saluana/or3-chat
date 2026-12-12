import type { WorkspaceModelChoices } from '~~/shared/ai/workspace-models';
import type { TemplatePage } from '~~/shared/workspace-templates/schema';
import type { TemplateSelections } from './template-inventory';

export interface TemplatePluginOptions {
    /** Offered to people instead of being turned on. */
    optional: string[];
    /** What each plugin adds, in the creator's words. */
    descriptions: Record<string, string>;
}

export interface TemplateDraftSettings {
    chosen: TemplateSelections;
    pluginOptions?: TemplatePluginOptions;
    models?: WorkspaceModelChoices;
    slug: string;
    slugEdited?: boolean;
}

export interface TemplateDraft {
    page: TemplatePage;
    saved: number;
    settings?: TemplateDraftSettings;
    cardId?: string;
    version?: string;
}

function openStore() {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('or3-template-drafts', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('drafts');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore, done: (result: T) => void, fail: (error: unknown) => void) => void) {
    const db = await openStore();
    try {
        return await new Promise<T>((resolve, reject) => {
            const transaction = db.transaction('drafts', mode);
            let result: T;
            transaction.oncomplete = () => resolve(result);
            transaction.onabort = () => reject(transaction.error ?? new Error('The draft change was cancelled.'));
            action(transaction.objectStore('drafts'), value => { result = value; }, error => {
                reject(error);
                transaction.abort();
            });
        });
    } finally {
        db.close();
    }
}

// Stored drafts may predate the current shape, so check them before use.
function valid(value: unknown) {
    const draft = value as { page?: Partial<TemplatePage> } | undefined;
    return typeof draft?.page?.title === 'string' && Array.isArray(draft.page.sections) ? value as TemplateDraft : undefined;
}

export function loadDraft(key: string) {
    return run<TemplateDraft | undefined>('readonly', (store, done) => {
        const request = store.get(key);
        request.onsuccess = () => done(valid(request.result));
    });
}

/** Compare and write in one transaction so edits in another tab cannot replace the reviewed draft. */
export function changeDraft(
    key: string,
    change: (current: TemplateDraft | undefined) => Omit<TemplateDraft, 'saved' | 'version'> | undefined,
) {
    return run<TemplateDraft | undefined>('readwrite', (store, done, fail) => {
        const request = store.get(key);
        request.onsuccess = () => {
            try {
                const next = change(valid(request.result));
                const draft = next && { ...next, saved: Date.now(), version: crypto.randomUUID() };
                if (draft) store.put(draft, key);
                else store.delete(key);
                done(draft);
            } catch (error) {
                fail(error);
            }
        };
    });
}
