import { HostStore } from './host-store.ts';
type Kind = 'binding' | 'route' | 'inbound' | 'reply' | 'live';

/** Opaque lookup keys and encrypted payloads share the transcript's SQLite transaction. */
export abstract class ChannelRecords extends HostStore {
    channelRecord<T>(kind: Kind, bindingId: string, key = ''): T | undefined {
        const lookup = this.envelope.index('channel', kind, bindingId, key);
        const row = this.get(
            'SELECT payload FROM channel_records WHERE kind=? AND binding_id=? AND lookup=?',
            kind,
            bindingId,
            lookup,
        );
        return row && this.envelope.decrypt<T>(row.payload, 'channel', kind, bindingId, lookup);
    }
    channelList<T>(kind: Kind, bindingId?: string, pending = false): T[] {
        return this.all(
            'SELECT binding_id,lookup,payload FROM channel_records WHERE kind=? AND (? IS NULL OR binding_id=?) AND (?=0 OR pending=1) ORDER BY rowid',
            kind,
            bindingId ?? null,
            bindingId ?? null,
            +pending,
        ).map((r) => this.envelope.decrypt<T>(r.payload, 'channel', kind, String(r.binding_id), String(r.lookup)));
    }
    putChannelRecord(kind: Kind, bindingId: string, key: string, value: unknown, sessionKey?: string) {
        const lookup = this.envelope.index('channel', kind, bindingId, key);
        const payload = this.envelope.encrypt(value, 'channel', kind, bindingId, lookup);
        if (kind === 'route')
            return (
                this.run(
                    'INSERT OR IGNORE INTO channel_records(kind,binding_id,lookup,payload,session_key) VALUES(?,?,?,?,?)',
                    kind,
                    bindingId,
                    lookup,
                    payload,
                    this.envelope.index('channel-session', sessionKey!),
                ).changes === 1
            );
        this.run(
            'INSERT INTO channel_records(kind,binding_id,lookup,payload,pending) VALUES(?,?,?,?,?) ON CONFLICT(kind,binding_id,lookup) DO UPDATE SET payload=excluded.payload',
            kind,
            bindingId,
            lookup,
            payload,
            +(kind === 'inbound'),
        );
        return true;
    }
    /** Everything kept about one conversation. Its event IDs stay known, so nothing old is delivered again. */
    protected deleteChannelConversation(bindingId: string, conversationId: string) {
        for (const row of this.all(
            "SELECT kind,lookup,payload FROM channel_records WHERE binding_id=? AND kind IN ('route','inbound','reply','live')",
            bindingId,
        )) {
            const [kind, lookup] = [String(row.kind), String(row.lookup)];
            const record = this.envelope.decrypt<{ conversationId?: string }>(row.payload, 'channel', kind, bindingId, lookup);
            if (record.conversationId === conversationId)
                this.run('DELETE FROM channel_records WHERE kind=? AND binding_id=? AND lookup=?', kind, bindingId, lookup);
        }
    }
    markChannelNotified(bindingId: string, eventId: string) {
        this.run(
            "UPDATE channel_records SET pending=0 WHERE kind='inbound' AND binding_id=? AND lookup=?",
            bindingId,
            this.envelope.index('channel', 'inbound', bindingId, eventId),
        );
    }
}
