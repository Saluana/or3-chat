import { computed, shallowRef } from 'vue';
import { useChatToolPreferences } from '~/composables/chat/useChatToolPreferences';
import type { ChatToolPreferences } from '~/utils/chat/tool-preferences';

export interface ChatConnectorSummary {
    id: string;
    name: string;
    actions: ReadonlyArray<{ toolName: string }>;
}

export interface MissingConnectorKeyEntry {
    id: string;
    name: string;
    message: string;
}

export interface ChatConnectorsView {
    ready: { readonly value: boolean };
    preferences: { readonly value: ChatToolPreferences };
    connectors: { readonly value: readonly ChatConnectorSummary[] };
    missingKeys: { readonly value: readonly MissingConnectorKeyEntry[] };
}

type ChatConnectorsFactory = (
    options: Parameters<typeof useChatToolPreferences>[0],
    chat?: ReturnType<typeof useChatToolPreferences>
) => ChatConnectorsView;

const connectorsImpl = shallowRef<ChatConnectorsFactory | null>(null);

export function registerChatConnectorsImpl(factory: ChatConnectorsFactory): void {
    connectorsImpl.value = factory;
}

/**
 * Reactive bridge for chat composer components so they do not statically import
 * the full connectors/MCP/Zod runtime during initial page boot.
 */
export function useChatConnectorsRead(
    options: Parameters<typeof useChatToolPreferences>[0],
    chat = useChatToolPreferences(options)
) {
    const live = computed(() => connectorsImpl.value?.(options, chat) ?? null);
    return {
        ready: computed(() => live.value?.ready.value ?? false),
        preferences: computed(() => live.value?.preferences.value ?? chat.preferences.value),
        connectors: computed(() => live.value?.connectors.value ?? []),
        missingKeys: computed(() => live.value?.missingKeys.value ?? []),
    };
}
