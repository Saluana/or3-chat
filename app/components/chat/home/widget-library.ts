import Dexie, { type Table } from 'dexie';
import { z } from 'zod';
import { generatedBlock, widgetHtml, type GeneratedBlock } from '~~/shared/workspace-chat-home/generated';

// A design has its own copy of the markup. Home assets are retired when
// their last instance is removed. Never store personal progress or grants.
const savedWidget = z.strictObject({ entryId: z.uuid().optional(), block: generatedBlock, html: widgetHtml, savedAt: z.number() });
export type SavedWidget = z.infer<typeof savedWidget>;
let table: Table<SavedWidget, [string, string]> | undefined;

function library() {
    if (!table) {
        const db = new Dexie('or3-home-widget-library');
        db.version(1).stores({ designs: '' });
        table = db.table('designs');
    }
    return table;
}

export async function listWidgets(scope: string) {
    const entries = await library().where(':id').between([scope, ''], [scope, '\uffff']).toArray();
    return entries.flatMap(entry => {
        const result = savedWidget.safeParse(entry);
        return result.success ? [result.data] : [];
    }).sort((a, b) => b.savedAt - a.savedAt);
}

export function saveWidget(scope: string, block: GeneratedBlock, html: string) {
    const entry = savedWidget.parse({ block, html, savedAt: Date.now() });
    const designs = library();
    return designs.db.transaction('rw', designs, async () => {
        // The original design keeps its legacy key. Duplicated instances share
        // markup but get independent entries, updated by subsequent saves.
        const existing = (await listWidgets(scope)).find(item =>
            item.block.assetId === block.assetId && item.block.id === block.id);
        const entryId = existing ? existing.entryId ?? block.assetId
            : await designs.get([scope, block.assetId]) ? crypto.randomUUID() : block.assetId;
        return designs.put({ ...entry, entryId }, [scope, entryId]);
    });
}

export function removeWidget(scope: string, entryId: string) {
    return library().delete([scope, entryId]);
}

const prefix = 'data:text/plain;base64,';
export function widgetUpload(html: string) {
    const bytes = new TextEncoder().encode(widgetHtml.parse(html));
    return prefix + btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
}

export function draftWidgetHtml(data: string | undefined) {
    if (!data?.startsWith(prefix)) return;
    try {
        const bytes = Uint8Array.from(atob(data.slice(prefix.length)), c => c.charCodeAt(0));
        return widgetHtml.safeParse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).data;
    } catch { return undefined; }
}
