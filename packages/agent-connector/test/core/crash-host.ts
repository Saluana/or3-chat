/** The connector as its own program, for `crash.test.ts`. Told where to, it kills itself as a power cut would. */
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentApi } from '../../src/server/agent-api.ts';
import { JournalStore, LOCAL_OWNER_ID, type AdapterRuntime } from '../../src/index.ts';
import { binding } from './fixture.ts';

const [dataDir, point] = process.argv.slice(2) as [string, string];
const crash = (at: string) => { if (point === at) process.kill(process.pid, 'SIGKILL'); };
const store = new JournalStore({ dataDir, hostName: 'Test Computer' });
if (!store.listBindings(LOCAL_OWNER_ID).length) {
    store.setToggles({ userEnabled: true });
    store.createBinding(binding());
    store.createThread(LOCAL_OWNER_ID, { bindingId: 'binding', title: 'Private Thread' });
}
const api = new AgentApi({
    store,
    runtime: {
        detectCatalog: () => [], pauseBinding() {}, resumeBinding() {}, reconnectBinding() {}, disconnectBinding() {}, cancelApproval() {},
        sendTurn(ctx) {
            crash('saved');
            store.markAgentAccepted(LOCAL_OWNER_ID, ctx.turn.requestId);
            crash('accepted');
            // Something the agent does in the world, which must never happen twice.
            appendFileSync(join(dataDir, 'done.txt'), ctx.turn.userText + '\n');
            crash('acted');
            return { dispatched: true, accepted: true, completed: true };
        },
    } as Partial<AdapterRuntime> as AdapterRuntime,
});
await api.start({ recoverBindings: true });
const client = api.connect({ kind: 'owner', from: 'window' });
process.on('message', (request: { method: string; path: string; body?: unknown }) => {
    if (request.method === 'POST') crash('fetched');
    void client.request(request).then(answer => process.send!(answer));
});
const [thread] = store.listThreads(LOCAL_OWNER_ID);
process.send!({ thread: thread!.id });
