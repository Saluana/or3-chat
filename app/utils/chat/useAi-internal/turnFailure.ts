import type { Ref } from 'vue';
import type { TypedHookEngine } from '~/core/hooks/typed-hooks';
import type { SendResult } from '~/utils/chat/types';
import { asAppError, reportError } from '~/utils/errors';
import { contextAdmissionFailureReason } from '~~/shared/chat/context-budget';
import { ToolIterationLimitError } from '~~/shared/chat/stream-errors';
import { AssistantWriteConflict } from '~/utils/chat/generation-lease';
import { finalizeRequest, type ChatRequest, type RequestFinalization } from './requestController';
import type { createChatViewProjection } from './viewProjection';

export interface TurnLifecyclePorts {
    hooks: TypedHookEngine;
    reportFinalization: (result: RequestFinalization) => void;
    isStaleDevModuleError: (error: unknown) => boolean;
    view: Pick<ReturnType<typeof createChatViewProjection>, 'tailAssistant'> & {
        visibleRequest: Ref<ChatRequest | null>;
        abortController: Ref<AbortController | null>;
        loading: Readonly<Ref<boolean>>;
        activeRequest: () => ChatRequest | null;
        isDetached: () => boolean;
        resetStream: () => void;
    };
}

interface FailureContext {
    phase: 'dispatch' | 'native';
    requestId: string;
    threadId: string;
    userMessageId: string;
    modelId: string | undefined;
    grantWarning?: { message: string; show: () => void };
}

export async function finalizeTurnFailure(
    ports: TurnLifecyclePorts,
    scope: ChatRequest,
    error: unknown,
    ctx: FailureContext,
): Promise<SendResult> {
    const { view, hooks, reportFinalization } = ports;
    const { requestId, userMessageId, threadId, grantWarning } = ctx;
    if (error instanceof Error && error.name === 'AbortError' && view.isDetached()) {
        return { status: 'detached', requestId, reason: 'detached', userMessageId };
    }
    if (view.visibleRequest.value === scope && view.tailAssistant.value?.id === scope.assistantMessageId) {
        scope.message = view.tailAssistant.value;
    }
    const stopped = scope.cancelled || scope.abortController?.signal.aborted === true;
    if (stopped && scope.stopConfirmation && !(await scope.stopConfirmation)) {
        scope.attached.value = false;
        return {
            status: 'detached', requestId, reason: 'detached',
            userMessageId, assistantMessageId: scope.assistantMessageId,
        };
    }
    const raw = error instanceof Error ? error : new Error(String(error));
    const conflict = error instanceof AssistantWriteConflict ? error.reason : undefined;
    let recoverPrompt = false;
    if (conflict === 'missing' && scope.ownsView() && !stopped) {
        // Restore text only when the original row is absent. Never resurrect
        // deleted or superseded history, or send another request automatically.
        const db = scope.originDb;
        recoverPrompt = await db.transaction('r', db.threads, db.messages, async () =>
            !(await db.threads.get(threadId))?.deleted && !(await db.messages.get(userMessageId))
        ).catch(() => false);
    }
    const conflictMessage = conflict === 'missing'
        ? 'The local reply disappeared during generation. Check your chat and Files before retrying. Free disk space if needed.'
        : conflict ? 'The saved reply changed or was removed. OR3 stopped this stream to avoid overwriting the chat.' : undefined;
    const fallbackMessage = conflictMessage || grantWarning?.message || (ports.isStaleDevModuleError(error)
        ? 'The development server reloaded. Reload OR3, then retry the saved message from the conversation.'
        : undefined);
    const visible = asAppError(raw, {
        code: 'ERR_STREAM_FAILURE',
        operation: conflict ? undefined : 'chat_reply',
        ...(fallbackMessage ? { fallbackMessage } : {}),
    });
    if (stopped) {
        const result: SendResult = {
            status: 'aborted', requestId, reason: 'aborted',
            userMessageId, assistantMessageId: scope.assistantMessageId,
        };
        reportFinalization(await finalizeRequest(scope, {
            outcome: 'aborted', messageError: 'stopped',
            persistence: scope.backgroundAdmissionId ? 'tracker' : 'request',
            beforePersist: async () => {
                await hooks.doAction('ai.chat.send:action:after', { threadId, aborted: true });
            },
        }));
        return result;
    }

    const reason = contextAdmissionFailureReason(raw) ?? contextAdmissionFailureReason(visible)
        ?? (error instanceof ToolIterationLimitError ? 'tool_iteration_limit' : 'stream_error');
    const result: SendResult = {
        status: 'failed', requestId, reason, error: visible.message,
        ...(recoverPrompt && scope.ownsView() ? { recoverPrompt: true } : {}),
        userMessageId, assistantMessageId: scope.assistantMessageId,
    };
    if (grantWarning && scope.ownsView()) grantWarning.show();
    const finalization = await finalizeRequest(scope, {
        outcome: 'failed',
        persistence: conflict ? 'superseded' : 'request',
        error: visible,
        messageError: ctx.phase === 'native' && reason === 'context_full' ? 'context_full' : 'stream_interrupted',
        generationState: 'interrupted',
        // Keep even an empty failed turn visible and retryable after a reload.
        beforePersist: async () => {
            if (scope.ownsView()) scope.accumulator.finalize({ error: visible });
            await hooks.doAction('ai.chat.stream:action:error', {
                threadId, streamId: scope.streamId, error: visible, aborted: false,
            });
        },
    });
    reportFinalization(finalization);
    // Preserve recovery actions and diagnostics for specific provider failures.
    const inlineOnly = finalization.interruptionShown && visible.code === 'ERR_STREAM_FAILURE' && !fallbackMessage;
    reportError(visible, {
        code: 'ERR_STREAM_FAILURE',
        diagnostic: { checkpoint: scope.diagnosticCheckpoint, localRequestId: requestId },
        tags: { domain: 'chat', threadId, streamId: scope.streamId || '', modelId: ctx.modelId || '', stage: 'stream' },
        toast: !grantWarning && !inlineOnly,
    });
    return result;
}

export function releaseTurnView(view: TurnLifecyclePorts['view'], scope: ChatRequest) {
    if (view.activeRequest() === scope && view.abortController.value) {
        view.abortController.value = null;
    }
    setTimeout(() => {
        if (view.activeRequest() === null && !view.loading.value && scope.accumulator.state.finalized) {
            view.resetStream();
        }
    }, 0);
}
