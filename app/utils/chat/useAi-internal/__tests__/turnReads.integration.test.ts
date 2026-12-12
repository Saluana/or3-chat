import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { expect, it } from 'vitest';
import { captureTurnReads } from '../turnReads';

it('only reuses prior rows across the accepted pair and invalidates grants on writes', async () => {
    const db = new Dexie('turn-reads-' + crypto.randomUUID());
    db.version(1).stores({ current_messages: 'id,thread_id', current_kv: 'id,name' });
    try {
        await db.open();
        const messages = db.table('current_messages');
        const reads = captureTurnReads();
        expect(reads.unchanged()).toBe(true);
        await db.transaction('rw', messages, async () => {
            await messages.add({ id: 'user', thread_id: 'thread' });
            await messages.add({ id: 'assistant', thread_id: 'thread' });
        });
        expect(reads.unchanged()).toBe(false);
        expect(reads.priorMessagesCurrent('user', 'assistant')).toBe(true);
        expect(reads.priorMessagesCurrent('user', 'different')).toBe(false);
        expect(reads.preferencesCurrent()).toBe(true);
        await db.table('current_kv').put({ id: 'prefs', name: 'chat-tools:thread' });
        expect(reads.preferencesCurrent()).toBe(false);
        await messages.update('user', { data: 'changed' });
        expect(reads.priorMessagesCurrent('user', 'assistant')).toBe(false);
    } finally { await db.delete(); }
});
