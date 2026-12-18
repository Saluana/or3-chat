/**
 * @module composables/chat/useChatInputBridge
 *
 * **Purpose**
 * Provides a lightweight bridge for programmatic message injection into existing ChatInputDropper
 * instances. Allows pane plugin API to submit explicit text through the native send flow without
 * re-hydrating thread history or duplicating user messages. Reuses exact UI pipeline.
 *
 * **Responsibilities**
 * - Maintain registry of chat input instances keyed by paneId
 * - Allow registration/unregistration of input APIs
 * - Provide `programmaticPrefill()` to inject text without sending
 * - Provide `programmaticSend()` to submit explicit text without changing the draft
 * - Check for pane existence via `hasPane()`
 *
 * **Non-responsibilities**
 * - Does NOT manage thread history or message persistence (see useAi.ts)
 * - Does NOT send messages directly (delegates to native ChatInputDropper send handler)
 * - Does NOT handle editor content beyond text (attachments managed by ChatInputDropper)
 * - Does NOT validate pane permissions or thread access
 *
 * **Registry Pattern (Singleton)**
 * - Module-scoped ref (`registry`) ensures all callers share state
 * - Registry is NOT persisted (ephemeral session state)
 * - Each pane registers its input API on mount (ChatContainer)
 * - Unregister on pane close or HMR cleanup
 *
 * **Lifecycle & Cleanup**
 * - `registerPaneInput(paneId, api)` called by ChatContainer (client only)
 * - `unregisterPaneInput(paneId)` called on pane close or HMR dispose
 * - **HMR safety**: Re-registering same paneId replaces existing entry (no duplicates)
 * - **Memory leak risk**: Stale entries accumulate if unregister is not called
 * - **Cleanup expectation**: Callers MUST call `unregisterPaneInput` on unmount
 *
 * **Usage Pattern**
 * ```ts
 * // In ChatContainer.vue (register on mount)
 * onMounted(() => registerPaneInput(paneId, inputApi));
 * onBeforeUnmount(() => unregisterPaneInput(paneId));
 *
 * // In pane plugin (programmatic send)
 * const result = await programmaticSend(paneId, 'Hello!');
 * if ('userMessageId' in result && result.userMessageId) {
 *   console.log('Message sent');
 * }
 * ```
 *
 * **Error Handling**
 * - `programmaticSend()` catches exceptions and returns a typed failed result
 * - Dev-mode logs send failures (console.debug)
 * - Returns an `unavailable` rejection if the pane is not registered
 * - Does NOT throw (safe for plugin code)
 */

/**
 * Lightweight bridge allowing programmatic message injection to existing ChatInputDropper instances
 * without re-hydrating thread history or duplicating user messages. Each ChatContainer will register
 * its input + send handler keyed by paneId. The pane plugin API can submit explicit text through
 * the native onSend path (which already drives useChat/sendMessage and streaming) for a given pane.
 *
 * This avoids: (1) re-loading thread history, (2) re-sending duplicate user message content, and
 * (3) bypassing internal hook ordering. It reuses the exact UI pipeline.
 *
 * Contract:
 * registerPaneInput(paneId, api)   -> called by ChatContainer (client only)
 * unregisterPaneInput(paneId)      -> cleanup (HMR / pane close)
 * programmaticPrefill(paneId, text) -> sets and focuses editor text only
 * programmaticSend(paneId, text)    -> submits explicit text and preserves the draft
 * hasPane(paneId)                  -> helper
 *
 * The ChatInputDropper exposes a minimal imperative API (setText, send). We attach it via ref binding.
 */

import { ref, watch } from 'vue';
import type { SendResult } from '~/utils/chat/types';
import type { StoredAttachmentSource } from '~/components/chat/file-upload-utils';

interface ChatInputImperativeApi {
    tabId?: string;
    setText(t: string): void;
    canUseMediaTool?: (name: string) => boolean;
    appendWidgetPrompt?: (text: string) => Promise<void>;
    focus(): void;
    triggerSend(): Promise<SendResult>; // send current text/attachments
    sendText?: (text: string) => Promise<SendResult>; // submit without changing the draft
    insertReference?: (reference: { id: string; source: 'document' | 'chat' | 'file'; label: string }, afterText?: string) => Promise<boolean>;
    attachFile?: (file: File) => Promise<boolean>;
    attachStoredFile?: (reference: StoredAttachmentSource) => Promise<boolean>;
}

interface RegisteredPaneInput {
    paneId: string;
    api: ChatInputImperativeApi;
}

const registry = ref<RegisteredPaneInput[]>([]);

/**
 * Internal helper to find registered pane by ID.
 *
 * @param paneId - Pane identifier
 * @returns Registered pane input or null
 */
function find(paneId: string) {
    return registry.value.find((r) => r.paneId === paneId) || null;
}

/**
 * Registers a chat input API for a pane.
 *
 * **Behavior**
 * - Adds pane to registry or replaces existing entry (HMR-safe)
 * - Should be called by ChatContainer on mount
 * - **Must be paired with `unregisterPaneInput` on unmount**
 *
 * @param paneId - Unique pane identifier
 * @param api - Imperative API (setText, triggerSend)
 */
export function registerPaneInput(paneId: string, api: ChatInputImperativeApi) {
    const index = registry.value.findIndex(entry => entry.paneId === paneId);
    // Replacement must retire the old registration's asynchronous work.
    if (index >= 0) registry.value.splice(index, 1, { paneId, api });
    else registry.value.push({ paneId, api });
}

/**
 * Unregisters a chat input API for a pane.
 *
 * **Behavior**
 * - Removes pane from registry
 * - Should be called on pane close or HMR cleanup
 * - **Required to prevent memory leaks**
 *
 * @param paneId - Unique pane identifier
 */
export function unregisterPaneInput(paneId: string) {
    registry.value = registry.value.filter((r) => r.paneId !== paneId);
}

/**
 * Programmatically sends a message to a pane.
 *
 * **Behavior**
 * - Submits explicit text via `api.sendText(text)` without touching the draft
 * - Reuses native admission, settings and send hooks
 * - Awaits and returns the native composer's real `SendResult`
 *
 * **Error Handling**
 * - Catches exceptions from input API
 * - Logs failures in dev mode (console.debug)
 * - Does NOT throw
 *
 * @param paneId - Unique pane identifier
 * @param text - Message text to send
 * @returns the native send result, including durable message IDs
 */
export async function programmaticSend(
    paneId: string,
    text: string
): Promise<SendResult> {
    const r = find(paneId);
    if (!r?.api.sendText) return { status: 'rejected', reason: 'unavailable' };
    try {
        return await r.api.sendText(text);
    } catch (e) {
        if (import.meta.dev)
            console.debug('[useChatInputBridge] send failed', e);
        return {
            status: 'failed',
            requestId: 'programmatic-send',
            reason: 'stream_error',
            error: e instanceof Error ? e.message : String(e),
        };
    }
}

export function paneHasMediaTool(paneId: string, tabId: string | undefined, name: string) {
    const input = find(paneId)?.api;
    return !!input && input.tabId === tabId && !!input.canUseMediaTool?.(name);
}

/** Append plain text only to the tab that displayed the widget. */
export function appendHomePrompt(paneId: string, tabId: string | undefined, text: string) {
    const input = find(paneId)?.api;
    if (input && input.tabId === tabId) return input.appendWidgetPrompt?.(text);
}

/** Focus the originating composer without changing its text, attachments, or tab. */
export function focusPaneInput(paneId: string): boolean {
    const registered = find(paneId);
    if (!registered) return false;
    registered.api.focus();
    return true;
}

/**
 * Places text in a pane's composer without submitting it.
 *
 * This is used when another surface wants to start a chat for the user while
 * still leaving them in control of the message they send.
 */
export function programmaticPrefill(
    paneId: string,
    text: string
): { status: 'ready' } | { status: 'unavailable' } {
    const registered = find(paneId);
    if (!registered) return { status: 'unavailable' };
    registered.api.setText(text);
    registered.api.focus();
    return { status: 'ready' };
}

/** Insert a removable mention without replacing the user's current draft. */
export async function programmaticInsertReference(paneId: string,
    reference: { id: string; source: 'document' | 'chat' | 'file'; label: string }, afterText?: string):
    Promise<{ status: 'ready' } | { status: 'unavailable' }> {
    const registered = find(paneId);
    const inserted = afterText === undefined ? await registered?.api.insertReference?.(reference)
        : await registered?.api.insertReference?.(reference, afterText);
    if (!inserted || !registered || find(paneId) !== registered) return { status: 'unavailable' };
    registered.api.focus();
    return { status: 'ready' };
}

/** Reuse native validation, policy, persistence and model attachment handling. */
export async function programmaticAttachFile(paneId: string, file: File): Promise<{ status: 'ready' } | { status: 'unavailable' }> {
    const registered = find(paneId);
    if (!registered?.api.attachFile) return { status: 'unavailable' };
    if (!await registered.api.attachFile(file) || find(paneId) !== registered) return { status: 'unavailable' };
    registered.api.focus();
    return { status: 'ready' };
}

/** Attach a saved original through native intake without hashing unchanged bytes again. */
export async function programmaticAttachStoredFile(
    paneId: string,
    reference: StoredAttachmentSource,
    { focus = true } = {},
): Promise<{ status: 'ready' } | { status: 'unavailable' }> {
    const registered = find(paneId);
    if (!registered?.api.attachStoredFile) return { status: 'unavailable' };
    try {
        if (!await registered.api.attachStoredFile(reference) || find(paneId) !== registered) return { status: 'unavailable' };
        if (focus) registered.api.focus();
        return { status: 'ready' };
    } catch {
        return { status: 'unavailable' };
    }
}

/**
 * Checks if a pane is registered.
 *
 * @param paneId - Unique pane identifier
 * @returns true if pane is registered, false otherwise
 */
export function hasPane(paneId: string, tabId?: string) {
    const registered = find(paneId);
    return !!registered && (tabId === undefined || registered.api.tabId === tabId);
}

/** Identify the current composer when duplicate tabs show the same chat. */
export function getPaneInputTabId(paneId: string): string | undefined {
    return find(paneId)?.api.tabId;
}

/** Tab navigation finishes before a lazily mounted composer may register. */
export function waitForPaneInput(paneId: string, signal: AbortSignal, tabId?: string): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (hasPane(paneId, tabId)) return Promise.resolve(true);
    return new Promise(resolve => {
        const finish = (ready: boolean) => {
            stop(); clearTimeout(timer); signal.removeEventListener('abort', cancelled); resolve(ready);
        };
        const cancelled = () => finish(false);
        const stop = watch(() => hasPane(paneId, tabId), registered => { if (registered) finish(true); }, { flush: 'sync' });
        const timer = setTimeout(() => finish(false), 2000);
        signal.addEventListener('abort', cancelled, { once: true });
        if (signal.aborted) finish(false);
    });
}
