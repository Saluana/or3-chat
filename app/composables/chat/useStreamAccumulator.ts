/**
 * @module composables/chat/useStreamAccumulator
 *
 * **Purpose**
 * Provides a minimal, RAF-batched streaming text accumulator for chat message generation.
 * Replaces legacy `useTailStream` and ad-hoc reactive refs with a unified, performant solution.
 * Accumulates text and reasoning deltas from LLM streams and batches reactive updates to
 * minimize DOM thrashing and Vue reactivity overhead.
 *
 * **Responsibilities**
 * - Accumulate text and reasoning deltas via `append(delta, { kind })`
 * - Batch subsequent reactive writes using RAF
 * - Provide `finalize()` with success/error/abort semantics (idempotent)
 * - Expose readonly reactive `StreamingState` for UI consumption
 * - Track version counter for lightweight change detection
 * - Warn on excessive memory accumulation (>100KB) in dev mode
 *
 * **Non-responsibilities**
 * - Does NOT handle network streaming or fetch (see openRouterStream, useAi)
 * - Does NOT persist messages to DB (see useAi message persistence)
 * - Does NOT manage UI rendering (see ChatMessage.vue, StreamingMessage.vue)
 * - Does NOT handle abort signals (caller manages AbortController)
 *
 * **State Lifecycle**
 * - Create: `createStreamAccumulator()` returns fresh accumulator with `isActive: true`
 * - Append: `append(delta, { kind })` buffers deltas and schedules a flush
 * - Finalize: `finalize({ error?, aborted? })` commits pending, sets `isActive: false`, `finalized: true`
 * - Reset: `reset()` clears state and prepares for new stream (reusable accumulator)
 *
 * **Performance**
 * - First reasoning and first answer flush in a microtask. Short replies then wait at least 48 ms between updates.
 * - Expected token rate: 10-100 tokens/sec from LLM (depends on model speed)
 * - Memory: typical message accumulates 1-10KB, warns at 100KB
 * - Version counter: increments on every flush (used by watchers)
 *
 * **Error Handling**
 * - `finalize({ error })` sets `state.error` and `finalized: true`
 * - Append/finalize after finalize are ignored with dev-mode warnings
 * - RAF cancellation is idempotent (safe to call multiple times)
 *
 * **Testing Strategy**
 * - Unit tests: verify RAF batching reduces mutation count
 * - Unit tests: verify finalize is idempotent
 * - Unit tests: verify reset clears state
 * - Integration tests: verify correct text accumulation from event sequences
 * - Performance tests: measure update latency under high token throughput
 *
 * **Migration Notes**
 * - Replaces `useTailStream` (deprecated)
 * - `UnifiedStreamingState` type alias is deprecated; use `StreamingState` instead
 *
 * **Public entry points**
 * - The composables barrel re-exports this module.
 * - New callers can create an accumulator directly with `createStreamAccumulator()`.
 * - The existing `useStreamAccumulator()` factory returns a separate instance per call.
 *
 * **Reading pending output**
 * - Reactive text reflects the last flush, which may lag the provider.
 * - Use getText() and getReasoning() when a checkpoint needs the latest deltas.
 * - Use hydrate() to replace the displayed prefix when reconnecting.
 * - Call reset() before reusing a finalized accumulator for a new reply.
 */
import { reactive } from 'vue';
import { normalizeStreamingMessage } from '~/utils/chat/messages';

const MEDIUM_STREAM_LENGTH = 20_000;
const LARGE_STREAM_LENGTH = 60_000;
const NORMAL_FLUSH_INTERVAL_MS = 48;
const MEDIUM_FLUSH_INTERVAL_MS = 80;
const LARGE_FLUSH_INTERVAL_MS = 125;

export interface StreamingState {
    text: string;
    reasoningText: string;
    isActive: boolean;
    finalized: boolean;
    aborted: boolean;
    error: Error | null;
    version: number; // increments on each flush for lightweight watchers
}

export type AppendKind = 'text' | 'reasoning';

export interface StreamAccumulatorApi {
    state: Readonly<StreamingState>;
    append(delta: string, options: { kind: AppendKind }): void;
    getText(): string;
    getReasoning(): string;
    replaceReasoning(text: string): void;
    hydrate(seed: {
        text?: unknown;
        reasoningText?: unknown;
    }): void;
    finalize(opts?: { error?: Error; aborted?: boolean }): void; // idempotent
    reset(): void; // prepare for a fresh stream
}

// Resolve rAF/CAF dynamically to honor test-time stubs and late availability
type GlobalWithRAF = typeof globalThis & {
    requestAnimationFrame?: (cb: FrameRequestCallback) => number;
    cancelAnimationFrame?: (id: number) => void;
};

function getRAF(): (cb: FrameRequestCallback) => number {
    return (globalThis as GlobalWithRAF).requestAnimationFrame as (
        cb: FrameRequestCallback
    ) => number;
}
function getCAF(): (id: number) => void {
    const g = globalThis as GlobalWithRAF;
    const caf = g.cancelAnimationFrame;
    if (typeof caf === 'function') return caf;
    return (id: number) => clearTimeout(id);
}

export function createStreamAccumulator(): StreamAccumulatorApi {
    const state = reactive<StreamingState>({
        text: '',
        reasoningText: '',
        isActive: true,
        finalized: false,
        aborted: false,
        error: null,
        version: 0,
    });
    let pendingMain: string[] = [];
    let pendingReasoning: string[] = [];
    let reasoningReplacement: string | null = null;
    let frame: number | null = null;
    let frameLead = 8;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    let pendingLength = 0;
    let lastFlush: number | null = null;
    let microtaskToken: object | null = null;
    let _finalized = false;
    let emptyAppendWarnings = 0;
    
    // Track accumulated lengths to warn on excessive memory use
    const MAX_REASONABLE_LENGTH = 100_000; // 100KB of text
    let warnedAboutSize = false;

    function flush() {
        frame = null;
        microtaskToken = null;
        if (pendingMain.length) {
            state.text += pendingMain.join('');
            pendingMain = [];
        }
        if (reasoningReplacement !== null || pendingReasoning.length) {
            state.reasoningText = (reasoningReplacement ?? state.reasoningText) + pendingReasoning.join('');
            reasoningReplacement = null;
            pendingReasoning = [];
        }
        
        // Warn if accumulator grows too large (potential memory issue)
        /* v8 ignore start -- development-only memory diagnostic */
        if (!warnedAboutSize && import.meta.dev) {
            const totalLen = state.text.length + state.reasoningText.length;
            if (totalLen > MAX_REASONABLE_LENGTH) {
                console.warn('[stream] Accumulator exceeds 100KB', {
                    textLen: state.text.length,
                    reasoningLen: state.reasoningText.length,
                });
                warnedAboutSize = true;
            }
        }
        /* v8 ignore stop */
        
        pendingLength = 0;
        lastFlush = performance.now();
        state.version++;
    }

    function flushInterval() {
        const length = state.text.length + state.reasoningText.length + pendingLength;
        if (length >= LARGE_STREAM_LENGTH) return LARGE_FLUSH_INTERVAL_MS;
        if (length >= MEDIUM_STREAM_LENGTH) return MEDIUM_FLUSH_INTERVAL_MS;
        return NORMAL_FLUSH_INTERVAL_MS;
    }

    function schedule() {
        if (microtaskToken != null || _finalized) return;
        if (typeof (globalThis as GlobalWithRAF).requestAnimationFrame === 'function') {
            const interval = flushInterval();
            const delay = lastFlush == null
                ? 0 : Math.max(0, interval - (performance.now() - lastFlush));
            if (delay > 16) {
                if (timeout != null || frame != null) return;
                timeout = setTimeout(() => {
                    timeout = null;
                    frame = getRAF()(flushWhenDue);
                }, Math.max(0, Math.ceil(delay - frameLead)));
            } else if (frame == null) {
                if (timeout != null) clearTimeout(timeout);
                timeout = null;
                if (lastFlush == null) {
                    // Normally the first token flushes in a microtask. When
                    // resuming on a frame, allow for its observed latency.
                    const requestedAt = performance.now();
                    frame = getRAF()(() => {
                        frameLead = Math.min(16, Math.max(8, performance.now() - requestedAt));
                        flushWhenDue();
                    });
                } else {
                    frame = getRAF()(flushWhenDue);
                }
            }
            return;
        }
        flushInMicrotask();
    }

    function flushInMicrotask() {
        if (microtaskToken != null) return;
        const token = {};
        microtaskToken = token;
        queueMicrotask(() => {
            if (microtaskToken !== token) return;
            cancelScheduled();
            flush();
        });
    }

    function flushWhenDue() {
        frame = null;
        if (lastFlush != null && performance.now() - lastFlush < flushInterval()) {
            schedule();
            return;
        }
        flush();
    }

    function cancelScheduled() {
        if (timeout != null) clearTimeout(timeout);
        timeout = null;
        if (frame != null) getCAF()(frame);
        frame = null;
        microtaskToken = null;
    }

    /** Ensure stream not already finalized. Returns false if already finalized. */
    function ensureNotFinalized(op: string): boolean {
        if (_finalized) {
            /* v8 ignore start -- development-only misuse diagnostic */
            if (import.meta.dev) {
                console.warn(`[stream] ${op} after finalize ignored`);
            }
            /* v8 ignore stop */
            return false;
        }
        return true;
    }

    function append(delta: string, { kind }: { kind: AppendKind }) {
        if (!ensureNotFinalized('append')) return;
        if (!delta) {
            /* v8 ignore start -- development-only upstream diagnostic */
            if (import.meta.dev && ++emptyAppendWarnings <= 3) {
                console.warn(
                    '[stream] empty delta append ignored (possible upstream tokenization issue)'
                );
            }
            /* v8 ignore stop */
            return;
        }
        pendingLength += delta.length;
        if (kind === 'reasoning') pendingReasoning.push(delta);
        else pendingMain.push(delta);
        schedule();
        // Coalesce synchronous chunks, but let the first thought and first
        // visible answer beat the frame (including a pending reasoning timer).
        if (!state.text && (!state.reasoningText || pendingMain.length)) flushInMicrotask();
    }

    function finalize(opts?: { error?: Error; aborted?: boolean }) {
        if (!ensureNotFinalized('finalize')) return;
        _finalized = true;
        cancelScheduled();
        if (pendingMain.length || pendingReasoning.length || reasoningReplacement !== null) flush();
        else state.version++;
        if (opts?.error) state.error = opts.error;
        state.aborted = opts?.aborted === true;
        state.isActive = false;
        state.finalized = true;
    }

    function hydrate(seed: {
        text?: unknown;
        reasoningText?: unknown;
    }) {
        if (!ensureNotFinalized('hydrate')) return;
        cancelScheduled();
        pendingLength = 0;
        lastFlush = null;
        frameLead = 8;
        pendingMain = [];
        pendingReasoning = [];
        reasoningReplacement = null;
        const normalized = normalizeStreamingMessage({
            text: seed.text,
            reasoning_text: seed.reasoningText,
        });
        state.text = normalized.text;
        state.reasoningText = normalized.reasoningText ?? '';
        state.version++;
    }

    function reset() {
        cancelScheduled();
        pendingLength = 0;
        lastFlush = null;
        frameLead = 8;
        pendingMain = [];
        pendingReasoning = [];
        reasoningReplacement = null;
        _finalized = false;
        emptyAppendWarnings = 0;
        warnedAboutSize = false; // Reset warning flag
        state.text = '';
        state.reasoningText = '';
        state.error = null;
        state.aborted = false;
        state.isActive = true;
        state.finalized = false;
        state.version++;
    }

    const getReasoning = () => (reasoningReplacement ?? state.reasoningText) + pendingReasoning.join('');
    function replaceReasoning(text: string) {
        if (!ensureNotFinalized('replaceReasoning')) return;
        const previous = getReasoning();
        if (text === previous) return;
        pendingLength = Math.max(0, pendingLength + text.length - previous.length);
        reasoningReplacement = text;
        pendingReasoning = [];
        schedule();
        if (text && !state.text && !state.reasoningText) flushInMicrotask();
    }
    return { state, append, getText: () => state.text + pendingMain.join(''), getReasoning, replaceReasoning, hydrate, finalize, reset };
}

// Convenience factory (future usage) - could be extended to support options
export function useStreamAccumulator() {
    return createStreamAccumulator();
}

/**
 * @deprecated Use `StreamingState` instead. This alias exists for backward compatibility
 * with code that was written during the migration from legacy streaming infrastructure.
 * It will be removed in a future release.
 *
 * **Migration Guide**
 * Replace:
 * ```ts
 * import type { UnifiedStreamingState } from '~/composables/chat/useStreamAccumulator';
 * ```
 * With:
 * ```ts
 * import type { StreamingState } from '~/composables/chat/useStreamAccumulator';
 * ```
 */
export type { StreamingState as UnifiedStreamingState };
