import { JournalStore } from '../../src/storage/index.ts';
import { owner } from './fixture.ts';

const [dataDir, threadId] = process.argv.slice(2);
const store = new JournalStore({ dataDir });
for (const key of ['before-send', 'in-flight', 'accepted']) {
    const { turn } = store.storeTurn(owner, {
        threadId,
        idempotencyKey: key,
        userText: 'Private Prompt',
        hostGeneration: 1,
        bindingGeneration: 1,
    });
    if (key !== 'before-send') store.markDispatched(owner, turn.requestId);
    if (key === 'accepted') store.markAgentAccepted(owner, turn.requestId);
}
// Deliberately bypass normal connector shutdown and SQLite close.
process.exit(17);
