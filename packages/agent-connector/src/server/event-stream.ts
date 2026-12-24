import type { ServerResponse } from 'node:http';
import type { AgentEvent } from '../contracts/index.ts';
import type { JournalStore } from '../storage/index.ts';

const deletedFrame = (threadId: string) => 'event: thread-deleted\ndata: ' + JSON.stringify({ threadId }) + '\n\n';
/** Journal sequence is also the SSE cursor. Replay survives process restarts. */
export class EventStreams {
    #clients = new Map<
        ServerResponse,
        { expiresAt: number; cursor: number; queue: string[]; bytes: number; blocked: boolean }
    >();
    /** Deleted conversations leave no journal event, so a client that was away hears about them here. */
    #deleted: { seq: number; threadId: string }[] = [];
    #store: JournalStore;
    #owner: string;
    #workspace: string;
    constructor(store: JournalStore, owner: string, workspace: string) {
        this.#store = store;
        this.#owner = owner;
        this.#workspace = workspace;
    }
    open(res: ServerResponse, expiresAt: number, cursor: number) {
        const client = { expiresAt, cursor, queue: [] as string[], bytes: 0, blocked: false };
        this.#clients.set(res, client);
        res.on('close', () => this.#clients.delete(res));
        res.on('error', () => this.#clients.delete(res));
        res.on('drain', () => {
            client.blocked = false;
            while (!client.blocked && client.queue.length) {
                const frame = client.queue.shift()!;
                client.bytes -= Buffer.byteLength(frame);
                this.write(res, frame);
            }
        });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        this.write(res, ': connected\n\n');
        const replay = this.#store.eventsSince(this.#owner, cursor, 513);
        if (replay.length > 512 || cursor > this.#store.latestSeq()) {
            client.cursor = this.#store.latestSeq();
            this.write(res, 'id: ' + client.cursor + '\nevent: reset\ndata: {}\n\n');
        } else for (const event of replay) this.send(res, event);
        for (const { seq, threadId } of this.#deleted) if (seq >= cursor) this.write(res, deletedFrame(threadId));
    }
    private write(res: ServerResponse, frame: string) {
        const client = this.#clients.get(res);
        if (!client) return;
        if (res.destroyed || res.writableEnded || client.expiresAt <= this.#store.now()) {
            this.#clients.delete(res);
            res.end();
        } else if (client.blocked) {
            client.bytes += Buffer.byteLength(frame);
            if (client.queue.length >= 128 || client.bytes > 512 * 1024) {
                this.#clients.delete(res);
                res.destroy();
            } else client.queue.push(frame);
        } else client.blocked = !res.write(frame);
    }
    private send(res: ServerResponse, event: AgentEvent) {
        const client = this.#clients.get(res);
        if (!client || event.seq <= client.cursor) return;
        if (this.#store.getThread(this.#owner, event.threadId).workspaceId !== this.#workspace) return;
        client.cursor = event.seq;
        this.write(res, 'id: ' + event.seq + '\ndata: ' + JSON.stringify(event) + '\n\n');
    }
    publish(event: AgentEvent) {
        for (const res of this.#clients.keys()) this.send(res, event);
    }
    threadDeleted(threadId: string) {
        this.#deleted = [...this.#deleted.slice(-63), { seq: this.#store.latestSeq(), threadId }];
        for (const res of this.#clients.keys()) this.write(res, deletedFrame(threadId));
    }
    // Host pause and resume can happen outside this process without a thread event.
    refreshHost() {
        for (const res of this.#clients.keys()) this.write(res, 'event: reset\ndata: {}\n\n');
    }
    tick(heartbeat: boolean) {
        for (const [res, client] of this.#clients)
            if (heartbeat || client.expiresAt <= this.#store.now()) this.write(res, ': heartbeat\n\n');
    }
    close() {
        for (const res of this.#clients.keys()) res.end();
        this.#clients.clear();
    }
}
