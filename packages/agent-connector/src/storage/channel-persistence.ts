import type {
    ChannelBinding,
    ChannelConversationRoute,
    ChannelPersistencePort,
    ChannelReplyRecord,
    PersistedChannelEvent,
    ChannelNotice,
} from '../adapters/channel/index.ts';
import { fileInfo, type ChannelFileInfo } from '../adapters/channel/channel-contract.ts';
import type { ChannelInboundEvent } from '../contracts/index.ts';
import { requireCondition as check } from './host-store.ts';
import type { JournalStore } from './journal-store.ts';

export type ChannelInboundRecord = PersistedChannelEvent & ChannelInboundEvent;

/** Delivery, notification intent and any matching turn receipt commit together. */
export class SqliteChannelPersistencePort implements ChannelPersistencePort {
    readonly store: JournalStore;
    constructor(store: JournalStore) {
        this.store = store;
    }
    async saveBinding(binding: ChannelBinding, revive = false) {
        this.store.transaction(() => {
            const old = this.store.channelRecord<ChannelBinding>('binding', binding.bindingId);
            if (old)
                check(
                    (old.revokedAt !== undefined) === revive &&
                        binding.ownerId === old.ownerId &&
                        binding.workspaceId === old.workspaceId &&
                        binding.authorizationGeneration > old.authorizationGeneration,
                    'stale_authority',
                );
            this.store.putChannelRecord('binding', binding.bindingId, '', binding);
        });
    }
    async getBinding(id: string) {
        return this.store.channelRecord<ChannelBinding>('binding', id);
    }
    async listBindings() {
        return this.store.channelList<ChannelBinding>('binding');
    }
    private active(scope: Pick<ChannelBinding, 'bindingId' | 'ownerId' | 'workspaceId'>) {
        const binding = this.store.channelRecord<ChannelBinding>('binding', scope.bindingId);
        check(
            binding &&
                binding.revokedAt === undefined &&
                binding.ownerId === scope.ownerId &&
                binding.workspaceId === scope.workspaceId,
            'stale_authority',
        );
        const agent = this.store.requireActiveBinding(scope.ownerId, scope.bindingId);
        check(agent.protocol === 'channel' && agent.workspaceId === scope.workspaceId, 'stale_authority');
        return binding;
    }
    async claimConversationRoute(route: ChannelConversationRoute): Promise<'matched' | 'claimed' | 'conflict'> {
        return this.store.transaction(() => {
            this.active(route);
            const prior = this.store.channelRecord<ChannelConversationRoute>(
                'route',
                route.bindingId,
                route.conversationId,
            );
            if (prior) return prior.remoteSessionKey === route.remoteSessionKey ? 'matched' : 'conflict';
            return this.store.putChannelRecord(
                'route',
                route.bindingId,
                route.conversationId,
                route,
                route.remoteSessionKey,
            )
                ? 'claimed'
                : 'conflict';
        });
    }
    async getConversationRoute(id: string, conversation: string) {
        return this.store.channelRecord<ChannelConversationRoute>('route', id, conversation);
    }
    async persistInboundEvent(event: ChannelInboundRecord) {
        return this.store.transaction(() => {
            this.active(event);
            const { bindingId, eventId, conversationId, sessionKey, replyToRequestId } = event;
            check(event.senderBindingId === bindingId && (event.trust as unknown) === 'untrusted');
            const { media, ...envelope } = event;
            const mediaInfo = media?.map(fileInfo);
            const old = this.store.channelRecord<ChannelInboundRecord & { mediaInfo?: ChannelFileInfo[] }>('inbound', bindingId, eventId);
            if (old) {
                const same =
                    old.conversationId === conversationId &&
                    old.content.text === event.content.text &&
                    old.sessionKey === sessionKey &&
                    old.replyToRequestId === replyToRequestId &&
                    old.turnOutcome === event.turnOutcome &&
                    JSON.stringify(old.mediaInfo) === JSON.stringify(mediaInfo);
                return { persisted: false, duplicate: same, conflict: !same };
            }
            const route = this.store.channelRecord<ChannelConversationRoute>('route', bindingId, conversationId);
            check(route?.remoteSessionKey === sessionKey, 'stale_authority');
            const result = this.store.persistChannelMessage(event.ownerId, {
                bindingId,
                eventId,
                conversationId,
                content: event.content.text,
                title: event.content.text.trim().split(/\r?\n/)[0].slice(0, 100) || media?.[0]?.name.slice(0, 100) || 'New chat',
                media: media?.map((file, i) => ({ ...file, sizeBytes: mediaInfo![i].sizeBytes })),
                timestamp: event.timestamp,
                replyToRequestId,
                turnOutcome: event.turnOutcome,
            });
            // Already delivered once, to a conversation the owner has since deleted.
            if (result.duplicate) return { persisted: false, duplicate: true, conflict: false };
            this.store.putChannelRecord('inbound', bindingId, eventId, { ...envelope, mediaInfo });
            return { persisted: true, duplicate: false };
        });
    }
    async getInboundEvent(id: string, eventId: string) {
        return this.store.channelRecord<ChannelInboundRecord>('inbound', id, eventId);
    }
    async listPendingNotifications(bindingId?: string): Promise<ChannelNotice[]> {
        return this.store
            .channelList<ChannelInboundRecord>('inbound', bindingId, true)
            .map(({ bindingId, conversationId, eventId }) => ({
                kind: 'channel_message',
                bindingId,
                conversationId,
                eventId,
            }));
    }
    async markNotified(bindingId: string, eventId: string) {
        this.store.markChannelNotified(bindingId, eventId);
    }
    async createReply(record: ChannelReplyRecord) {
        return this.store.transaction(() => {
            const { bindingId, requestId } = record;
            const prior = this.store.channelRecord<ChannelReplyRecord>('reply', bindingId, requestId);
            if (prior) return { created: false, record: prior };
            const binding = this.store.channelRecord<ChannelBinding>('binding', bindingId);
            check(
                binding && this.active(binding).authorizationGeneration === record.authorizationGeneration,
                'stale_authority',
            );
            const turn = this.store.getTurn(binding.ownerId, requestId);
            const thread = this.store.getThread(binding.ownerId, turn.threadId);
            const agent = this.store.requireActiveBinding(binding.ownerId, bindingId);
            check(
                turn.bindingId === bindingId &&
                    turn.state === 'dispatched' &&
                    turn.userText === record.text &&
                    turn.hostGeneration === agent.hostGeneration &&
                    turn.bindingGeneration === agent.bindingGeneration &&
                    thread.channelConversationId === record.conversationId,
                'stale_authority',
            );
            this.store.putChannelRecord('reply', bindingId, requestId, record);
            return { created: true, record };
        });
    }
    async updateReply(record: ChannelReplyRecord) {
        this.store.transaction(() => {
            const prior = this.store.channelRecord<ChannelReplyRecord>(
                'reply',
                record.bindingId,
                record.requestId,
            );
            check(
                prior &&
                    prior.conversationId === record.conversationId &&
                    prior.text === record.text &&
                    JSON.stringify(prior.attachments) === JSON.stringify(record.attachments) &&
                    prior.remoteSessionKey === record.remoteSessionKey,
            );
            this.store.putChannelRecord('reply', record.bindingId, record.requestId, record);
        });
    }
    async getReply(id: string, requestId: string) {
        const record = this.store.channelRecord<ChannelReplyRecord>('reply', id, requestId);
        // A delivery receipt can predate an unknown-outcome notice. Let the bridge
        // query the peer again without erasing the durable acceptance receipt.
        if (record?.state === 'accepted') {
            const binding = this.store.channelRecord<ChannelBinding>('binding', id);
            if (binding && this.store.getTurn(binding.ownerId, requestId).state === 'uncertain')
                return { ...record, state: 'uncertain' as const };
        }
        return record;
    }
    async listReplies(id: string) {
        return this.store.channelList<ChannelReplyRecord>('reply', id);
    }
}
