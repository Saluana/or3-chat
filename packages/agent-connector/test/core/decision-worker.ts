import { parentPort, workerData } from 'node:worker_threads';
import { JournalStore } from '../../src/storage/index.ts';

const { dataDir, owner, decision, barrier } = workerData as {
    dataDir: string;
    owner: string;
    decision: Parameters<JournalStore['resolveLocalApprovalOnce']>[1];
    barrier: SharedArrayBuffer;
};
const store = new JournalStore({ dataDir, now: () => 1000 });
const gate = new Int32Array(barrier);
try {
    parentPort!.postMessage('ready');
    if (Atomics.wait(gate, 0, 0, 5000) === 'timed-out') throw Error('barrier_timeout');
    try {
        const result = store.resolveLocalApprovalOnce(owner, decision);
        parentPort!.postMessage(result.status);
    } catch (error) {
        if (!(error instanceof Error) || error.message !== 'approval_closed') throw error;
        parentPort!.postMessage('closed');
    }
} finally {
    store.close();
}
