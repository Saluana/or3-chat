import { expect, it } from 'vitest';
import { type GeneratedBlock } from '~~/shared/workspace-chat-home/generated';
import { draftWidgetHtml, listWidgets, removeWidget, saveWidget, widgetUpload } from '../widget-library';
import { reconcileHomeWidgets } from '../home-widget-draft';

function example(): GeneratedBlock {
    return { kind: 'generated', id: crypto.randomUUID(), assetId: crypto.randomUUID(), title: 'Morning reset',
        fields: [{ key: 'start', label: 'Start', value: '7', type: 'number' }] };
}

it('isolates a saved design by account and workspace and keeps a reusable snapshot after removal', async () => {
    const block = example();
    const key = JSON.stringify(['owner', crypto.randomUUID()]);
    const html = '<p>🌤 朝</p>';
    await saveWidget(key, block, html);
    try {
        block.fields[0]!.value = '8';
        const [saved] = await listWidgets(key);
        expect(saved?.block.fields[0]?.value).toBe('7');
        expect(saved?.html).toBe(html);
        expect(await listWidgets(key + '2')).toEqual([]);
        expect(await listWidgets(JSON.stringify(['another', JSON.parse(key)[1]]))).toEqual([]);
        await saveWidget(key, block, html);
        expect(await listWidgets(key)).toHaveLength(1);
        expect((await listWidgets(key))[0]?.block.fields[0]?.value).toBe('8');
    } finally { await removeWidget(key, block.assetId); }
    expect(await listWidgets(key)).toEqual([]);
});

it('retains locally staged markup through a conflict without reviving retired designs', () => {
    const block = example();
    const retired = example();
    const data = widgetUpload('<div>日曜日</div>');
    const result = reconcileHomeWidgets({ version: 1, rows: [{ id: 'row', columns: 1,
        cells: [{ id: 'cell', span: 1, blocks: [block, retired] }] }] }, null, { [block.assetId]: data });
    expect(result.layout?.rows[0]?.cells[0]?.blocks).toEqual([block]);
    expect(result.retired).toHaveLength(1);
    expect(draftWidgetHtml(data)).toEqual('<div>日曜日</div>');
    expect(draftWidgetHtml('data:image/webp;base64,QQ==')).toBeUndefined();
    expect(draftWidgetHtml('data:text/plain;base64,**')).toBeUndefined();
    expect(() => widgetUpload('🚀'.repeat(16385))).toThrow();
});

it('stores different configurations of one asset independently', async () => {
    const key = crypto.randomUUID();
    const original = example();
    const duplicate = { ...example(), assetId: original.assetId };
    duplicate.fields[0]!.value = '8';
    await saveWidget(key, original, '<p>One</p>');
    await saveWidget(key, duplicate, '<p>One</p>');
    const entries = await listWidgets(key);
    expect(entries.map(entry => entry.block.fields[0]!.value).sort()).toEqual(['7', '8']);
    await removeWidget(key, entries.find(entry => entry.block.id === duplicate.id)!.entryId!);
    expect((await listWidgets(key)).map(entry => entry.block)).toEqual([original]);
    await removeWidget(key, original.assetId);
});

it('retires a deleted widget while keeping new copies of its shared asset', () => {
    const removed = example();
    const kept = { ...example(), assetId: removed.assetId };
    const copy = { ...example(), assetId: removed.assetId };
    const layout = (...blocks: GeneratedBlock[]) => ({ version: 1 as const, rows: [{ id: 'row', columns: 1 as const,
        cells: [{ id: 'cell', span: 1 as const, blocks }] }] });
    const result = reconcileHomeWidgets(layout(removed, kept, copy), layout(kept), {}, layout(removed, kept));
    expect(result.retired).toEqual([removed.title]);
    expect(result.layout).toEqual(layout(kept, copy));
});

it('keeps intentional deletions, adopts remote additions and flags concurrent changes', () => {
    const untouched = example();
    const changed = example();
    const added = example();
    const layout = (...blocks: GeneratedBlock[]) => ({ version: 1 as const, rows: [{ id: 'row', columns: 1 as const,
        cells: [{ id: 'cell', span: 1 as const, blocks }] }] });
    const result = reconcileHomeWidgets(layout(), layout(untouched, { ...changed, title: 'Updated' }, added), {}, layout(untouched, changed));
    expect(result.deleted).toEqual(['Updated']);
    expect(result.added).toBe(1);
    expect(result.layout?.rows.flatMap(row => row.cells.flatMap(cell => cell.blocks))).toEqual([added]);
});
