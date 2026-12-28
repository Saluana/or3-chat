import type { ApiEvent } from '../../../agent-link/src/contract/index.ts';
import type { AgentEvent } from '../contracts/index.ts';
import type { JournalStore } from '../storage/index.ts';

/** One listener, however its events travel. */
export interface EventSink {
    /** Return a promise when there is no room for more. The next event waits for it. */
    send(item: ApiEvent): void | Promise<void>;
    /** Nothing more will come. */
    end(): void;
    /** Decides per event, because access can change while the stream is open. */
    accepts?(item: ApiEvent, bindingId?: string): boolean;
}
interface Client { cursor: number; queue: { item: ApiEvent; bytes: number }[]; bytes: number; blocked: boolean }

/** Journal sequence is also the cursor. Replay survives process restarts. */
export class EventStreams {
    #clients = new Map<EventSink, Client>();
    /** Deleted conversations leave no journal event, so a client that was away hears about them here. */
    #deleted: { seq: number; threadId: string; bindingId: string }[] = [];
    #lastEvictedDeletion = -1;
    #store: JournalStore;
    #owner: string;
    #workspace: string;
    constructor(store: JournalStore, owner: string, workspace: string) {
        this.#store = store;
        this.#owner = owner;
        this.#workspace = workspace;
    }
    open(sink: EventSink, cursor: number) {
        const client: Client = { cursor, queue: [], bytes: 0, blocked: false };
        this.#clients.set(sink, client);
        this.write(sink, { type: 'ready' });
        const replay = this.#store.eventsSince(this.#owner, cursor, 513);
        // Deleting a thread does not advance the journal, so even an equal cursor can have missed it.
        if (replay.length > 512 || cursor <= this.#lastEvictedDeletion || cursor > this.#store.latestSeq()) {
            client.cursor = this.#store.latestSeq();
            this.write(sink, { type: 'reset', seq: client.cursor });
        } else for (const event of replay) this.send(sink, event);
        for (const { seq, threadId, bindingId } of this.#deleted)
            if (seq >= cursor) this.write(sink, { type: 'deleted', threadId }, bindingId);
        return () => void this.#clients.delete(sink);
    }
    private write(sink: EventSink, item: ApiEvent, bindingId?: string) {
        const client = this.#clients.get(sink);
        if (!client || (sink.accepts && !sink.accepts(item, bindingId))) return;
        if (client.blocked) {
            const bytes = Buffer.byteLength(JSON.stringify(item));
            client.bytes += bytes;
            client.queue.push({ item, bytes });
            // Too slow to follow along. Reloading the state replaces everything that was waiting.
            if (client.queue.length > 128 || client.bytes > 512 * 1024) {
                client.cursor = this.#store.latestSeq();
                client.queue = [{ item: { type: 'reset', seq: client.cursor }, bytes: 0 }];
                client.bytes = 0;
            }
            return;
        }
        this.deliver(sink, client, item);
    }
    private deliver(sink: EventSink, client: Client, item: ApiEvent) {
        const full = sink.send(item);
        if (!full) return;
        client.blocked = true;
        // Delivering the next one may block it again.
        const free = () => !client.blocked;
        void full.then(() => {
            client.blocked = false;
            while (this.#clients.get(sink) === client && free() && client.queue.length) {
                const next = client.queue.shift()!;
                client.bytes -= next.bytes;
                this.deliver(sink, client, next.item);
            }
        }, () => {
            if (this.#clients.delete(sink)) sink.end();
        });
    }
    private send(sink: EventSink, event: AgentEvent) {
        const client = this.#clients.get(sink);
        if (!client || event.seq <= client.cursor) return;
        const thread = this.#store.getThread(this.#owner, event.threadId);
        if (thread.workspaceId !== this.#workspace) return;
        client.cursor = event.seq;
        this.write(sink, { type: 'event', seq: event.seq, event }, thread.bindingId);
    }
    publish(event: AgentEvent) {
        for (const sink of this.#clients.keys()) this.send(sink, event);
    }
    broadcast(item: ApiEvent) {
        for (const sink of this.#clients.keys()) this.write(sink, item);
    }
    threadDeleted(threadId: string, bindingId: string) {
        if (this.#deleted.length === 64) this.#lastEvictedDeletion = this.#deleted.shift()!.seq;
        this.#deleted.push({ seq: this.#store.latestSeq(), threadId, bindingId });
        for (const sink of this.#clients.keys()) this.write(sink, { type: 'deleted', threadId }, bindingId);
    }
    // Host pause and resume can happen outside this process without a thread event.
    refreshHost() {
        this.broadcast({ type: 'reset' });
    }
    close() {
        const sinks = [...this.#clients.keys()];
        this.#clients.clear();
        for (const sink of sinks) sink.end();
    }
}
