// Multi-pane state management composable for chat & documents
// Keeps pane logic outside of UI components for easier testing & extension.

import {
    ref,
    computed,
    onScopeDispose,
    getCurrentScope,
    markRaw,
    watch,
    toValue,
    type Ref,
    type ComputedRef,
    type MaybeRefOrGetter,
} from 'vue';
import { useLocalStorage } from '@vueuse/core';
import Dexie, { liveQuery, type Subscription } from 'dexie';
import { getDb, subscribeActiveWorkspaceDb, type Or3DB } from '~/db/client';
import type { Message } from '~/db/schema';
import { compareMessageOrder } from '~/db/messages';
import { useHooks } from '~/core/hooks/useHooks';
import {
    getGlobalMultiPaneApi,
    setGlobalMultiPaneApi,
} from '~/utils/multiPaneApi';
import { deriveMessageContent } from '~/utils/chat/messages';
import { answerRevisionOf, answerRevisionParentId, projectAnswerVersionRows } from '~/utils/chat/answer-revisions';
import {
    projectToolCall,
    storedMessagesToCanonicalTranscript,
} from '~/utils/chat/transcript';
import { usePaneApps } from './usePaneApps';
import { createRuntimeUuid } from '~~/shared/runtime-id';

type PaneAppGetter = ReturnType<typeof usePaneApps>['getPaneApp'];

// Pane mode: allow built-in modes with full autocomplete, but accept arbitrary strings for custom pane apps
export type PaneMode = 'chat' | 'doc' | (string & { _brand?: 'pane-mode' });

// Narrow pane message representation (always flattened string content)
export type MultiPaneMessage = {
    role: 'user' | 'assistant' | 'system' | 'tool';
    content: string;
    file_hashes?: string | null;
    id?: string;
    thread_id?: string;
    stream_id?: string;
    data?: Record<string, unknown> | null;
    reasoning_text?: string | null;
    index?: number | null;
    order_key?: string | null;
    created_at?: number | null;
    pending?: boolean;
    error?: string | null;
};

export interface PaneState {
    id: string;
    mode: PaneMode;
    threadId: string; // '' indicates unsaved/new chat
    /** Target thread while an async workspace-tab activation is in flight. */
    pendingThreadId?: string;
    /** Display only. Never supplied as the controller's history or a cached snapshot. */
    historyPreview?: { threadId: string; messages: MultiPaneMessage[]; openingPending?: Promise<boolean | undefined> };
    documentId?: string;
    messages: MultiPaneMessage[];
    validating: boolean;
}

export interface UseMultiPaneOptions {
    initialThreadId?: string;
    maxPanes?: MaybeRefOrGetter<number>; // default 3
    onFlushDocument?: (id: string) => void | Promise<void>;
    loadMessagesFor?: (id: string) => Promise<MultiPaneMessage[]>; // override for tests
    minPaneWidth?: number; // minimum width per pane in pixels (default 280)
    maxPaneWidth?: number; // maximum width per pane in pixels (default 2000)
    storageKey?: string; // localStorage key for persisting widths (default 'pane-widths')
    allowMultiplePanes?: MaybeRefOrGetter<boolean>; // responsive or policy-level pane creation guard
}

export interface UseMultiPaneApi {
    panes: Ref<PaneState[]>;
    activePaneIndex: Ref<number>;
    activePaneId: ComputedRef<string | null>;
    canAddPane: ComputedRef<boolean>;
    newWindowTooltip: ComputedRef<string>;
    addPane: () => string | null;
    closePane: (index: number) => Promise<void> | void;
    swapAdjacentPanes: (leftIndex: number) => void;
    setActive: (index: number) => void;
    focusPrev: (current: number) => void;
    focusNext: (current: number) => void;
    setPaneThread: (index: number, threadId: string, options?: { isCurrent?: () => boolean }) => Promise<boolean>;
    loadMessagesFor: (id: string) => Promise<MultiPaneMessage[]>;
    ensureAtLeastOne: () => void;
    newPaneForApp: (
        appId: string,
        opts?: { initialRecordId?: string }
    ) => Promise<void>;
    setPaneApp: (
        index: number,
        appId: string,
        opts?: { recordId?: string; isCurrent?: () => boolean }
    ) => Promise<void>;
    updatePane: (index: number, updates: Partial<PaneState>) => void;
    getPaneIndexById: (paneId: string) => number;
    getPaneById: (paneId: string) => PaneState | undefined;
    getPaneWidth: (index: number) => string;
    handleResize: (
        paneIndex: number,
        deltaX: number,
        persist?: boolean
    ) => void;
    persistPaneWidths: () => void;
    recalculateWidthsForContainer: (newContainerWidth: number) => void;
    paneWidths: Ref<number[]>;
}

function genId(): string {
    return createRuntimeUuid();
}

function createEmptyPane(initialThreadId = ''): PaneState {
    return {
        id: genId(),
        mode: 'chat',
        threadId: initialThreadId,
        messages: [],
        validating: false,
    };
}

type DbMessageRow = Message & {
    content?: string;
    data?: { content?: string; reasoning_text?: string | null; tool_calls?: unknown } | null;
};

/**
 * Fast structural validation for DB message rows.
 * Checks essential fields without heavy parsing.
 */
function isValidMessageRow(msg: unknown): msg is DbMessageRow {
    if (msg === null || typeof msg !== 'object') return false;
    const m = msg as Record<string, unknown>;
    return (
        typeof m.id === 'string' &&
        m.id.length > 0 &&
        typeof m.role === 'string' &&
        m.role.length > 0 &&
        // deleted should be boolean or undefined (truthy check)
        (m.deleted === undefined || typeof m.deleted === 'boolean')
    );
}

async function defaultLoadMessagesFor(id: string): Promise<MultiPaneMessage[]> {
    try {
        return await loadMessagesInDb(id, getDb());
    } catch (error) {
        if (import.meta.dev) console.error('[useMultiPane] Failed to load messages:', error);
        return [];
    }
}

const PREVIEW_ROWS = 32;
type PublishPreview = (messages: MultiPaneMessage[], openingPending?: Promise<boolean | undefined>) => void;
type HistoryReadPlan = { cuts?: number[]; pending?: boolean };

// The index cursor breaks ties by primary key rather than canonical order.
// Discard the incomplete bucket and start on a complete prompt. A revision
// decision or a link outside the window requires the full projection.
function recentTurnRows(tail: Message[]): Message[] {
    const boundary = tail.at(-1)!.index;
    const rows = tail.filter(row => isValidMessageRow(row) && row.index > boundary && !row.deleted)
        .sort(compareMessageOrder);
    const start = rows.findIndex(row => row.role === 'user');
    if (start < 0) return [];
    const turns = rows.slice(start);
    const ids = new Set(turns.map(row => row.id));
    for (const row of turns) {
        const parent = answerRevisionParentId(row);
        if (row.pending || answerRevisionOf(row) || (parent !== undefined && !ids.has(parent))) return [];
    }
    return turns;
}

// Appends normally advance the index by 1,000. Use that spacing only to
// estimate the size of a read. Keep the same cuts on subsequent live queries
// so Dexie can reuse unaffected ranges when a message changes.
function historyCuts(lastIndex: number): number[] {
    if (!Number.isFinite(lastIndex) || lastIndex <= 0) return [];
    const parts = Math.min(16, Math.ceil(lastIndex / 2_000_000));
    return Array.from({ length: parts - 1 }, (_, i) => (lastIndex / parts) * (i + 1));
}

async function loadMessagesInDb(id: string, db: Or3DB, preview?: PublishPreview, plan?: HistoryReadPlan): Promise<MultiPaneMessage[]> {
    if (!id) return [];
    const range = () => db.messages.where('[thread_id+index]')
        .between([id, Dexie.minKey], [id, Dexie.maxKey]);
    if (preview) {
        const tail = await range().reverse().limit(PREVIEW_ROWS + 1).toArray();
        if (tail.length <= PREVIEW_ROWS) return projectPaneMessages(id, tail.reverse());
        const recent = recentTurnRows(tail);
        if (recent.length) preview(projectPaneMessages(id, recent));
        if (plan) plan.cuts = historyCuts(tail[0]!.index);
    }
    // Recovery checks every stored row, including rows hidden by answer
    // selection. Never infer that a thread is settled from the preview.
    const project = (rows: Message[]) => {
        if (plan) plan.pending = rows.some(row => row.pending === true);
        return projectPaneMessages(id, rows);
    };
    const cuts = plan?.cuts;
    if (!cuts?.length) return project(await range().toArray());

    // Issue every range synchronously inside the same liveQuery. IndexedDB
    // can fetch the next range while Dexie tracks edits to the previous one.
    // Half-open intervals keep ties together, including sparse/renumbered
    // histories and writes beyond the last index seen by the preview.
    const bounds = [Dexie.minKey, ...cuts, Dexie.maxKey];
    const pages = await Promise.all(bounds.slice(1).map((upper, i) =>
        db.messages.where('[thread_id+index]').between([id, bounds[i]], [id, upper], true, false).toArray()
    ));
    return project(pages.flat());
}

export function projectPaneMessages(id: string, msgs: Message[]): MultiPaneMessage[] {
    const validRows: DbMessageRow[] = [];
    let skippedCount = 0;

    for (const msg of msgs) {
        // Validate stored rows, then filter tombstones in the same bulk pass.
        if (!isValidMessageRow(msg)) {
            skippedCount++;
            if (import.meta.dev) {
                console.warn(
                    '[useMultiPane] Skipping invalid message row:',
                    msg
                );
            }
            continue;
        }

        if (!msg.deleted) validRows.push(msg);
    }

    validRows.sort((left, right) =>
        compareMessageOrder(
            { id: left.id, index: Number.isFinite(left.index) ? left.index : 0, order_key: left.order_key ?? '' },
            { id: right.id, index: Number.isFinite(right.index) ? right.index : 0, order_key: right.order_key ?? '' }
        )
    );
    const visibleRows = projectAnswerVersionRows(validRows);
    // Pane seeds skip the controller's history reload. Reconcile their
    // separate tool rows through the same canonical projection first.
    const hasToolCalls = visibleRows.some(row => Array.isArray(row.data?.tool_calls) && row.data.tool_calls.length > 0);
    // Canonical reconciliation preserves row positions. A pane needs only
    // the call state, not provider messages or synthetic tool-result rows.
    const canonical = hasToolCalls ? storedMessagesToCanonicalTranscript(visibleRows) : undefined;
    const result: MultiPaneMessage[] = [];
    for (const [index, row] of visibleRows.entries()) {
        const canonicalCalls = canonical?.[index]?.toolCalls;
        let data = row.data;
        if (canonicalCalls?.length) {
            const storedCalls = new Map<string, Record<string, unknown>>();
            const rawCalls: unknown = data?.tool_calls;
            if (Array.isArray(rawCalls)) {
                for (const rawCall of rawCalls as unknown[]) {
                    if (!rawCall || typeof rawCall !== 'object' || Array.isArray(rawCall)) continue;
                    const call = rawCall as Record<string, unknown>;
                    if (typeof call.id === 'string' && call.id) storedCalls.set(call.id, call);
                }
            }
            // Keep presentation/plugin metadata by stable ID. Canonical result,
            // error and status must override stale embedded execution fields.
            data = { ...data, tool_calls: canonicalCalls.map((call) => ({
                ...(call.callId ? storedCalls.get(call.callId) : undefined),
                ...projectToolCall(call),
            })) };
        }
        const content = deriveMessageContent({
            content: row.content,
            data,
        });

        result.push({
            ...(row.answerVersions ? { answerVersions: row.answerVersions } : {}),
            role: row.role as 'user' | 'assistant' | 'system' | 'tool',
            content,
            file_hashes: row.file_hashes,
            id: row.id,
            thread_id: row.thread_id || id,
            stream_id: row.stream_id ?? undefined,
            pending: row.pending === true,
            error: row.error ?? null,
            data: data ?? undefined,
            reasoning_text: data?.reasoning_text || null,
            index: typeof row.index === 'number' ? row.index : null,
            order_key: row.order_key ?? null,
            created_at:
                typeof row.created_at === 'number' ? row.created_at : null,
        } as MultiPaneMessage);
    }

    // Dev-only diagnostics
    if (import.meta.dev && skippedCount > 0) {
        console.warn(
            `[useMultiPane] Skipped ${skippedCount} invalid message(s) for thread ${id}`
        );
    }

    return result;
}

let cachedPaneAppGetter: PaneAppGetter | null = null;

function ensurePaneAppGetter(): PaneAppGetter {
    if (!cachedPaneAppGetter) {
        cachedPaneAppGetter = usePaneApps().getPaneApp;
    }
    return cachedPaneAppGetter;
}

/**
 * `useMultiPane`
 *
 * Purpose:
 * Manages multi-pane state for chat and document panes.
 *
 * Behavior:
 * - Tracks panes and active index
 * - Loads thread messages on demand
 * - Persists pane widths with local storage
 * - Emits pane hooks for open, close, and thread changes
 *
 * Constraints:
 * - Pane widths rely on `document` for measurement
 * - Message loading assumes Dexie table shape when using defaults
 *
 * Non-Goals:
 * - Does not render panes or UI
 * - Does not enforce business rules for pane app content
 *
 * @example
 * ```ts
 * const { addPane, setPaneThread } = useMultiPane({ maxPanes: 3 });
 * addPane();
 * await setPaneThread(0, 'thread-123');
 * ```
 */
export function useMultiPane(
    options: UseMultiPaneOptions = {}
): UseMultiPaneApi {
    const {
        initialThreadId = '',
        maxPanes: configuredMaxPanes = 3,
        minPaneWidth = 280,
        maxPaneWidth = 2000,
        storageKey = 'pane-widths',
    } = options;

    const panes = ref<PaneState[]>([createEmptyPane(initialThreadId)]);
    const activePaneIndex = ref(0);
    const activePaneId = computed(
        () => panes.value[activePaneIndex.value]?.id ?? null
    );
    const hooks = useHooks();
    const paneLoadGenerations = new Map<string, number>();
    let workspaceReadGeneration = 0;
    let disposed = false;
    const isDisposed = () => disposed;
    const closingPaneIds = new Set<string>();
    const pendingPaneCreations = ref(0);

    // Width management state using useLocalStorage
    const paneWidths = useLocalStorage<number[]>(storageKey, [], {
        deep: true,
        listenToStorageChanges: true,
        serializer: {
            read: (raw: string): number[] => {
                try {
                    const parsed: unknown = JSON.parse(raw);
                    if (!Array.isArray(parsed)) return [];
                    const isValidArray = parsed.every(
                        (w): w is number => typeof w === 'number' && w > 0
                    );
                    if (!isValidArray) return [];
                    return parsed.map((w) =>
                        Math.max(minPaneWidth, Math.min(maxPaneWidth, w))
                    );
                } catch {
                    return [];
                }
            },
            write: (value: number[]): string => {
                return JSON.stringify(value);
            },
        },
    });

    const multiplePanesAllowed = computed(
        () =>
            options.allowMultiplePanes === undefined ||
            toValue(options.allowMultiplePanes)
    );
    const maxPanes = computed(() =>
        Math.max(1, Math.floor(toValue(configuredMaxPanes)))
    );
    const canAddPane = computed(
        () =>
            multiplePanesAllowed.value &&
            panes.value.length + pendingPaneCreations.value < maxPanes.value
    );
    const newWindowTooltip = computed(() => {
        if (!multiplePanesAllowed.value) return 'Single pane on this display';
        return canAddPane.value
            ? 'New window'
            : `Max ${maxPanes.value} windows`;
    });

    const loadMessagesFor = options.loadMessagesFor || defaultLoadMessagesFor;
    let readObservedHistory: ((id: string, preview?: PublishPreview) => MultiPaneMessage[] | Promise<MultiPaneMessage[]>) | undefined;

    if (getCurrentScope() && typeof (globalThis as { window?: unknown }).window !== 'undefined' && !options.loadMessagesFor) {
        // Use the first observed read to seed a cold pane. A recently viewed
        // history keeps its observation ranges so writes can invalidate it
        // while hidden, without reading that thread again until it is opened.
        const workspaceRevision = ref(0);
        const HISTORY_CACHE_SIZE = 20;
        const HISTORY_RESAMPLE_INTERVAL_MS = 2000;
        type HistoryObserver = {
            subscription?: Subscription;
            retry?: ReturnType<typeof setTimeout>;
            timer?: ReturnType<typeof setTimeout>;
            cancelWait?: () => void;
            lastStart?: number;
            allowImmediate?: boolean;
            failures: number;
            active?: Promise<MultiPaneMessage[]>;
            generation: number;
            messages?: MultiPaneMessage[];
            initial?: Promise<MultiPaneMessage[]>;
            resolveInitial?: (messages: MultiPaneMessage[]) => void;
            rejectInitial?: (error: unknown) => void;
        };
        const histories = new Map<string, HistoryObserver>();
        const isShown = (id: string) => panes.value.some(pane => pane.mode === 'chat' && pane.threadId === id);
        const clearInitial = (observer: HistoryObserver) => {
            observer.resolveInitial = undefined;
            observer.rejectInitial = undefined;
            observer.initial = undefined;
        };
        const settleInitial = (observer: HistoryObserver, messages: MultiPaneMessage[]) => {
            observer.resolveInitial?.(messages);
            clearInitial(observer);
        };
        const releaseObserver = (id: string, observer: HistoryObserver) => {
            histories.delete(id);
            observer.generation++;
            observer.subscription?.unsubscribe();
            if (observer.retry) clearTimeout(observer.retry);
            observer.cancelWait?.();
            settleInitial(observer, []);
        };
        const releaseHistories = () => {
            for (const [id, observer] of histories) releaseObserver(id, observer);
        };
        const trimHistories = (keepId?: string) => {
            for (const [id, observer] of histories) {
                if (id === keepId || observer.initial || isShown(id)) continue;
                if (!observer.messages || observer.timer || observer.active || histories.size > HISTORY_CACHE_SIZE) {
                    releaseObserver(id, observer);
                }
            }
        };
        const stopWorkspace = subscribeActiveWorkspaceDb(() => {
            workspaceReadGeneration++;
            releaseHistories();
            for (const pane of panes.value) {
                pane.historyPreview = undefined;
                pane.messages = [];
            }
            workspaceRevision.value++;
        });
        function observeHistory(id: string, preview?: PublishPreview): HistoryObserver {
            const existing = histories.get(id);
            if (existing) return existing;

            const db = getDb();
            const observer: HistoryObserver = { failures: 0, generation: 0 };
            const plan: HistoryReadPlan = {};
            histories.set(id, observer);
            const isCurrent = () => histories.get(id) === observer && getDb() === db;
            const subscribe = () => {
                if (!isCurrent()) return;
                observer.retry = undefined;
                observer.subscription = liveQuery(async () => {
                    if (!isCurrent()) return [];
                    // Dexie retained the exact ranges read by this thread.
                    // Invalidation of a hidden snapshot needs no database scan.
                    if (!observer.initial && !isShown(id)) {
                        releaseObserver(id, observer);
                        return [];
                    }
                    observer.cancelWait?.();
                    const generation = ++observer.generation;
                    // A superseded read can still be using IndexedDB. Keep
                    // actual reads serial and let only the latest waiter run.
                    if (observer.active) await Dexie.Promise.resolve(observer.active).catch(() => {});
                    if (generation !== observer.generation || !isCurrent()) return [];
                    const elapsed = observer.lastStart === undefined ? Infinity : Math.max(0, performance.now() - observer.lastStart);
                    const delay = observer.allowImmediate ? 0 : Math.max(0, HISTORY_RESAMPLE_INTERVAL_MS - elapsed);
                    observer.allowImmediate = !delay && observer.lastStart !== undefined && elapsed >= HISTORY_RESAMPLE_INTERVAL_MS;
                    if (delay) {
                        const proceed = await new Promise<boolean>(resolve => {
                            observer.cancelWait = () => { clearTimeout(observer.timer); observer.timer = undefined; observer.cancelWait = undefined; resolve(false); };
                            observer.timer = setTimeout(() => { observer.timer = undefined; observer.cancelWait = undefined; resolve(true); }, delay);
                        });
                        if (!proceed) return [];
                    }
                    if (generation !== observer.generation || !isCurrent()) return [];
                    if (observer.lastStart !== undefined) observer.lastStart = performance.now();
                    const publish = preview;
                    preview = undefined;
                    const active = loadMessagesInDb(id, db, publish && (rows => {
                        if (!isCurrent() || generation !== observer.generation) return;
                        // Only the snapshot accepted by liveQuery may settle the
                        // opening check. Failed reads fall back to normal recovery.
                        publish(rows, observer.initial?.then(
                            snapshot => isCurrent() && snapshot === observer.messages ? plan.pending : undefined,
                            () => undefined
                        ));
                    }), plan);
                    observer.active = active;
                    try { return await active; }
                    finally { if (observer.active === active) observer.active = undefined; }
                }).subscribe({
                    next: messages => {
                        if (!isCurrent()) return;
                        // Allow one prompt refresh after the first snapshot.
                        if (observer.lastStart === undefined) {
                            observer.lastStart = performance.now();
                            observer.allowImmediate = true;
                        }
                        observer.failures = 0;
                        observer.messages = markRaw(messages);
                        settleInitial(observer, messages);
                        for (const pane of panes.value) {
                            if (pane.mode === 'chat' && pane.threadId === id) pane.messages = messages;
                        }
                        if (histories.size > HISTORY_CACHE_SIZE) trimHistories(id);
                    },
                    error: error => {
                        if (!isCurrent()) return;
                        observer.generation++;
                        observer.cancelWait?.();
                        observer.subscription?.unsubscribe();
                        observer.messages = undefined;
                        observer.rejectInitial?.(error);
                        clearInitial(observer);
                        observer.lastStart = undefined;
                        observer.allowImmediate = false;
                        const delay = Math.min(30_000, 1000 * 2 ** Math.min(observer.failures++, 5));
                        observer.retry = setTimeout(subscribe, delay);
                        if (import.meta.dev) console.warn('[useMultiPane] History observation failed:', error);
                    },
                });
            };
            subscribe();
            return observer;
        }
        readObservedHistory = (id, preview) => {
            const observer = observeHistory(id, preview);
            histories.delete(id);
            histories.set(id, observer);
            return observer.messages ?? (observer.initial ??= new Promise((resolve, reject) => {
                observer.resolveInitial = resolve;
                observer.rejectInitial = reject;
            }));
        };
        const stopWatching = watch(
            () => [workspaceRevision.value, ...panes.value.map(pane => `${pane.id}\0${pane.mode}\0${pane.threadId}`)],
            () => {
                const ids = new Set(panes.value.filter(pane => pane.mode === 'chat' && pane.threadId).map(pane => pane.threadId));
                for (const id of ids) observeHistory(id);
                trimHistories();
            },
            { immediate: true }
        );
        onScopeDispose(() => {
            stopWatching();
            stopWorkspace();
            releaseHistories();
        });
    }

    // -------- Width Management Functions --------

    /**
     * Fit pane widths to the available space while preserving their relative
     * proportions. The configured maximum is relaxed only when every pane
     * would need to exceed it to fill the container.
     */
    function fitWidthsToContainer(
        sourceWidths: number[],
        paneCount: number,
        containerWidth: number
    ): number[] {
        if (
            paneCount <= 0 ||
            !Number.isFinite(containerWidth) ||
            containerWidth <= 0
        ) {
            return [];
        }

        const targetWidth = Math.round(containerWidth);
        if (targetWidth < minPaneWidth * paneCount) {
            return new Array<number>(paneCount).fill(minPaneWidth);
        }

        const weights =
            sourceWidths.length === paneCount &&
            sourceWidths.every((width) => Number.isFinite(width) && width > 0)
                ? sourceWidths
                : new Array<number>(paneCount).fill(1);
        const effectiveMaxWidth = Math.max(
            maxPaneWidth,
            Math.ceil(targetWidth / paneCount)
        );
        const fitted = new Array<number>(paneCount).fill(0);
        const remainingIndexes = Array.from(
            { length: paneCount },
            (_, index) => index
        );
        let remainingWidth = targetWidth;

        while (remainingIndexes.length > 0) {
            const remainingWeight = remainingIndexes.reduce(
                (total, index) => total + (weights[index] ?? 1),
                0
            );
            const constrainedIndex = remainingIndexes.find((index) => {
                const share =
                    (remainingWidth * (weights[index] ?? 1)) / remainingWeight;
                return share < minPaneWidth || share > effectiveMaxWidth;
            });

            if (constrainedIndex === undefined) {
                for (const index of remainingIndexes) {
                    fitted[index] =
                        (remainingWidth * (weights[index] ?? 1)) /
                        remainingWeight;
                }
                break;
            }

            const share =
                (remainingWidth * (weights[constrainedIndex] ?? 1)) /
                remainingWeight;
            const constrainedWidth =
                share < minPaneWidth ? minPaneWidth : effectiveMaxWidth;
            fitted[constrainedIndex] = constrainedWidth;
            remainingWidth -= constrainedWidth;
            remainingIndexes.splice(
                remainingIndexes.indexOf(constrainedIndex),
                1
            );
        }

        const rounded = fitted.map((width) => Math.floor(width));
        let roundingDrift =
            targetWidth - rounded.reduce((total, width) => total + width, 0);
        const roundingOrder = fitted
            .map((width, index) => ({
                index,
                fraction: width - rounded[index]!,
            }))
            .sort((a, b) => b.fraction - a.fraction);
        for (const { index } of roundingOrder) {
            if (roundingDrift <= 0) break;
            if ((rounded[index] ?? effectiveMaxWidth) < effectiveMaxWidth) {
                rounded[index]! += 1;
                roundingDrift -= 1;
            }
        }

        return rounded;
    }

    // restoreWidths removed - useLocalStorage handles restoration automatically

    /**
     * Persist widths to localStorage (now handled by useLocalStorage reactivity)
     */
    function persistWidths() {
        // useLocalStorage automatically persists on change, but we trigger reactivity
        paneWidths.value = [...paneWidths.value];
    }

    /**
     * Normalize stored widths to match current pane count.
     * Truncates if stored widths exceed pane count to prevent localStorage bloat.
     */
    function normalizeStoredWidths(paneCount: number) {
        if (paneWidths.value.length > paneCount) {
            paneWidths.value = paneWidths.value.slice(0, paneCount);
        }
    }

    /**
     * Get width for a specific pane as a CSS value
     */
    function getPaneWidth(index: number): string {
        const paneCount = panes.value.length;

        // Single pane or no panes
        if (paneCount <= 1) return '100%';

        // Normalize widths if mismatch detected
        if (paneWidths.value.length > paneCount) {
            normalizeStoredWidths(paneCount);
        }

        // Treat stored pixel widths as proportional weights. Percentages keep
        // the rendered panes flush with the container even before a resize
        // observer has reconciled stale persisted values.
        if (
            paneWidths.value.length === paneCount &&
            index >= 0 &&
            index < paneWidths.value.length
        ) {
            const totalWidth = paneWidths.value.reduce(
                (total, width) => total + width,
                0
            );
            const paneWidth = paneWidths.value[index];
            if (
                typeof paneWidth === 'number' &&
                Number.isFinite(totalWidth) &&
                totalWidth > 0
            ) {
                return `${(paneWidth / totalWidth) * 100}%`;
            }
        }

        // Mismatch or no stored widths - fall back to equal distribution
        return `${100 / paneCount}%`;
    }

    /**
     * Initialize widths based on current container size
     */
    function initializeWidths() {
        const doc = (globalThis as {
            document?: { querySelector: (selector: string) => { clientWidth?: number } | null };
        }).document;
        if (!doc) return;

        const container = doc.querySelector('.pane-container');
        if (!container) return;

        const totalWidth = container.clientWidth ?? 0;
        if (!totalWidth) return;
        recalculateWidthsForContainer(totalWidth);
    }

    /**
     * Recalculate pane widths proportionally when container size changes.
     * This MUST be called when sidebar is toggled or window is resized.
     */
    function recalculateWidthsForContainer(newContainerWidth: number) {
        const paneCount = panes.value.length;
        if (paneCount <= 0) return;
        const fitted = fitWidthsToContainer(
            paneWidths.value,
            paneCount,
            newContainerWidth
        );
        if (fitted.length === paneCount) paneWidths.value = fitted;
    }

    /**
     * Handle resize drag
     * @param persist - Whether to persist to localStorage (default false, only persist on drag end)
     */
    function handleResize(paneIndex: number, deltaX: number, persist = false) {
        // Guard against invalid index
        if (
            paneIndex < 0 ||
            paneIndex >= panes.value.length - 1 ||
            !Number.isFinite(deltaX)
        ) {
            if (import.meta.dev) {
                console.warn(
                    '[useMultiPane] Invalid pane index for resize:',
                    paneIndex
                );
            }
            return;
        }

        // Initialize widths array if needed
        if (paneWidths.value.length !== panes.value.length) {
            initializeWidths();
        }

        // If still not initialized, can't resize
        if (paneWidths.value.length !== panes.value.length) {
            return;
        }

        // Calculate new widths
        const currentWidth = paneWidths.value[paneIndex];
        const nextWidth = paneWidths.value[paneIndex + 1];

        // Defensive: verify values are valid numbers
        if (
            typeof currentWidth !== 'number' ||
            typeof nextWidth !== 'number' ||
            !Number.isFinite(currentWidth) ||
            !Number.isFinite(nextWidth) ||
            currentWidth <= 0 ||
            nextWidth <= 0
        ) {
            return;
        }

        const pairWidth = currentWidth + nextWidth;
        const effectiveMaxWidth = Math.max(maxPaneWidth, pairWidth / 2);
        const minimumCurrentWidth = Math.max(
            minPaneWidth,
            pairWidth - effectiveMaxWidth
        );
        const maximumCurrentWidth = Math.min(
            effectiveMaxWidth,
            pairWidth - minPaneWidth
        );

        if (minimumCurrentWidth <= maximumCurrentWidth) {
            const newCurrentWidth = Math.max(
                minimumCurrentWidth,
                Math.min(maximumCurrentWidth, currentWidth + deltaX)
            );
            const newNextWidth = pairWidth - newCurrentWidth;

            // Use immutable update for proper reactivity
            const updated = [...paneWidths.value];
            updated[paneIndex] = newCurrentWidth;
            updated[paneIndex + 1] = newNextWidth;
            paneWidths.value = updated;

            // Only persist when explicitly requested (e.g., on drag end or keyboard resize)
            if (persist) {
                persistWidths();
            }
        }
    }

    // -------- End Width Management Functions --------

    async function setPaneThread(index: number, threadId: string, options: { isCurrent?: () => boolean } = {}): Promise<boolean> {
        const pane = panes.value[index];
        if (disposed || !pane) return false;
        const workspaceGeneration = workspaceReadGeneration;
        const loadGeneration =
            (paneLoadGenerations.get(pane.id) ?? 0) + 1;
        paneLoadGenerations.set(pane.id, loadGeneration);
        pane.historyPreview = undefined;
        const oldId = pane.threadId;
        let requested: string | false = threadId;
        if (import.meta.dev) {
            try {
                console.debug('[multiPane] setPaneThread:request', {
                    index,
                    oldId,
                    incoming: threadId,
                });
            } catch {
                /* intentionally empty */
            }
        }
        // Allow external transform / veto
        try {
            requested = (await hooks.applyFilters(
                'ui.pane.thread:filter:select',
                requested,
                pane,
                oldId
            )) as string | false;
        } catch {
            /* intentionally empty */
        }
        if (!panes.value.includes(pane) || paneLoadGenerations.get(pane.id) !== loadGeneration || workspaceGeneration !== workspaceReadGeneration || options.isCurrent?.() === false) return false;
        if (requested === false) return false; // veto
        // Clear association
        if (requested === '') {
            pane.mode = 'chat';
            pane.documentId = undefined;
            pane.threadId = '';
            pane.messages = [];
            if (oldId !== '')
                void hooks.doAction('ui.pane.thread:action:changed', {
                    pane,
                    oldThreadId: oldId,
                    newThreadId: '',
                    paneIndex: panes.value.indexOf(pane),
                    messageCount: 0,
                });
            if (import.meta.dev) {
                try {
                    console.debug('[multiPane] setPaneThread:cleared', {
                        index,
                        oldId,
                    });
                } catch {
                    /* intentionally empty */
                }
            }
            return true;
        }
        let loadedMessages: MultiPaneMessage[];
        if (readObservedHistory) {
            const db = getDb();
            const target = requested;
            const preview: PublishPreview = (messages, openingPending) => {
                if (!messages.length || disposed || workspaceGeneration !== workspaceReadGeneration ||
                    paneLoadGenerations.get(pane.id) !== loadGeneration || !panes.value.includes(pane) ||
                    pane.threadId !== oldId || pane.pendingThreadId !== target || options.isCurrent?.() === false) return;
                pane.historyPreview = markRaw({ threadId: target, messages, openingPending });
            };
            const history = readObservedHistory(target, pane.pendingThreadId === target && oldId !== target ? preview : undefined);
            try {
                loadedMessages = Array.isArray(history)
                    ? history
                    : await history.catch(() => loadMessagesInDb(target, db));
            } finally {
                if (paneLoadGenerations.get(pane.id) === loadGeneration) pane.historyPreview = undefined;
            }
        } else {
            loadedMessages = await loadMessagesFor(requested);
        }
        if (
            isDisposed() ||
            paneLoadGenerations.get(pane.id) !== loadGeneration ||
            workspaceGeneration !== workspaceReadGeneration ||
            pane.threadId !== oldId || options.isCurrent?.() === false ||
            !panes.value.includes(pane)
        ) {
            return false;
        }
        pane.mode = 'chat';
        pane.documentId = undefined;
        pane.threadId = requested;
        // Loaded history is replaced as a unit; recursively proxying every
        // message/content payload only adds memory and does not drive updates.
        pane.messages = markRaw(loadedMessages);
        if (oldId !== requested)
            void hooks.doAction('ui.pane.thread:action:changed', {
                pane,
                oldThreadId: oldId,
                newThreadId: requested,
                paneIndex: panes.value.indexOf(pane),
                messageCount: pane.messages.length,
            });
        if (import.meta.dev) {
            try {
                console.debug('[multiPane] setPaneThread:applied', {
                    index,
                    oldId,
                    newId: requested,
                    messages: pane.messages.length,
                });
            } catch {
                /* intentionally empty */
            }
        }
        return true;
    }

    function setActive(i: number) {
        if (i < 0 || i >= panes.value.length) return;
        if (i === activePaneIndex.value) return;
        const prevIndex = activePaneIndex.value;
        const prevPane = panes.value[prevIndex];
        activePaneIndex.value = i;
        const nextPane = panes.value[i];
        if (!nextPane) return;
        if (import.meta.dev) {
            try {
                console.debug('[multiPane] setActive', {
                    prevIndex,
                    nextIndex: i,
                    prevThread: prevPane?.threadId,
                    nextThread: panes.value[i]?.threadId,
                });
            } catch {
                /* intentionally empty */
            }
        }
        if (prevPane)
            void hooks.doAction('ui.pane.blur:action', {
                pane: prevPane,
                previousIndex: prevIndex,
            });
        // Preserve existing switch hook for compatibility
        void hooks.doAction('ui.pane.switch:action', {
            pane: nextPane,
            index: i,
            previousIndex: prevIndex,
        });
        void hooks.doAction('ui.pane.active:action', {
            pane: nextPane,
            index: i,
            previousIndex: prevIndex,
        });
    }

    /** Swap the pane identities and content at two adjacent positions. */
    function swapAdjacentPanes(leftIndex: number): void {
        if (
            !Number.isInteger(leftIndex) ||
            leftIndex < 0 ||
            leftIndex >= panes.value.length - 1
        ) return;

        const left = panes.value[leftIndex];
        const right = panes.value[leftIndex + 1];
        if (!left || !right) return;

        const activeId = activePaneId.value;
        panes.value.splice(leftIndex, 2, right, left);
        // Active state follows the pane, so swapping does not trigger a focus
        // change or a resource activation in the workspace tab host.
        if (activeId === left.id) activePaneIndex.value = leftIndex + 1;
        else if (activeId === right.id) activePaneIndex.value = leftIndex;
    }

    function addPane(): string | null {
        if (!canAddPane.value) return null;
        const pane = createEmptyPane();

        // Adjust widths for new pane
        if (
            paneWidths.value.length > 0 &&
            paneWidths.value.length === panes.value.length
        ) {
            const totalWidth = paneWidths.value.reduce((sum, w) => sum + w, 0);
            const newPaneWeight = totalWidth / panes.value.length;
            paneWidths.value = fitWidthsToContainer(
                [...paneWidths.value, newPaneWeight],
                panes.value.length + 1,
                totalWidth
            );
            persistWidths();
        }

        panes.value.push(pane);

        // Normalize widths after adding pane
        normalizeStoredWidths(panes.value.length);

        const prevIndex = activePaneIndex.value;
        const newIndex = panes.value.length - 1;
        setActive(newIndex);
        void hooks.doAction('ui.pane.open:action:after', {
            pane,
            index: newIndex,
            previousIndex: prevIndex === newIndex ? undefined : prevIndex,
        });
        return pane.id;
    }

    async function closePane(i: number) {
        if (panes.value.length <= 1) return; // never close last
        const closing = panes.value[i];
        if (disposed || !closing) return;
        const workspaceGeneration = workspaceReadGeneration;
        const closingMode = closing.mode;
        const closingDocumentId = closing.documentId;
        if (closingPaneIds.has(closing.id)) return;
        closingPaneIds.add(closing.id);
        try {
            void hooks.doAction('ui.pane.close:action:before', {
                pane: closing,
                index: i,
                previousIndex: activePaneIndex.value,
            });
            if (
                closing.mode === 'doc' &&
                closing.documentId &&
                options.onFlushDocument
            ) {
                await options.onFlushDocument(closing.documentId);
            }

            if (workspaceGeneration !== workspaceReadGeneration ||
                closing.mode !== closingMode || closing.documentId !== closingDocumentId) return;
            const closingIndex = panes.value.indexOf(closing);
            if (closingIndex === -1 || panes.value.length <= 1) return;

            if (
                paneWidths.value.length > closingIndex &&
                paneWidths.value.length === panes.value.length
            ) {
                const totalWidth = paneWidths.value.reduce(
                    (sum, width) => sum + width,
                    0
                );
                const remainingWidths = paneWidths.value.filter(
                    (_, index) => index !== closingIndex
                );
                paneWidths.value = fitWidthsToContainer(
                    remainingWidths,
                    panes.value.length - 1,
                    totalWidth
                );
                persistWidths();
            }

            const wasActive = closingIndex === activePaneIndex.value;
            panes.value.splice(closingIndex, 1);
            paneLoadGenerations.delete(closing.id);
            normalizeStoredWidths(panes.value.length);
            void hooks.doAction('ui.pane.close:action:after', {
                pane: closing,
                index: closingIndex,
            });

            if (!panes.value.length) {
                panes.value.push(createEmptyPane());
                activePaneIndex.value = 0;
                return;
            }
            if (wasActive) {
                const nextIndex = Math.min(
                    closingIndex,
                    panes.value.length - 1
                );
                const nextPane = panes.value[nextIndex];
                activePaneIndex.value = nextIndex;
                if (nextPane) {
                    // `setActive` intentionally skips the current index. Once the
                    // active pane is removed, that index can now point at a
                    // different pane, which still needs an active/switch event.
                    void hooks.doAction('ui.pane.switch:action', {
                        pane: nextPane,
                        index: nextIndex,
                        previousIndex: closingIndex,
                    });
                    void hooks.doAction('ui.pane.active:action', {
                        pane: nextPane,
                        index: nextIndex,
                        previousIndex: closingIndex,
                    });
                }
            } else if (closingIndex < activePaneIndex.value) {
                activePaneIndex.value -= 1;
            }
        } finally {
            closingPaneIds.delete(closing.id);
        }
    }

    function focusPrev(current: number) {
        if (panes.value.length < 2) return;
        const target = current - 1;
        if (target >= 0) setActive(target);
    }
    function focusNext(current: number) {
        if (panes.value.length < 2) return;
        const target = current + 1;
        if (target < panes.value.length) setActive(target);
    }

    function ensureAtLeastOne() {
        if (!panes.value.length) {
            panes.value.push(createEmptyPane());
            activePaneIndex.value = 0;
        }
    }

    /**
     * Create and open a new pane for a registered custom pane app.
     * @param appId - The id of the registered pane app
     * @param opts - Optional configuration (e.g., initialRecordId to reuse existing record)
     */
    async function newPaneForApp(
        appId: string,
        opts: { initialRecordId?: string } = {}
    ): Promise<void> {
        // Guard: check pane limit
        if (disposed || !canAddPane.value) {
            if (import.meta.dev) {
                console.warn(
                    `[multiPane] newPaneForApp: Cannot add pane, limit reached (${maxPanes.value})`
                );
            }
            return;
        }

        // Get pane app getter (module is already bundled statically)
        const getPaneApp = ensurePaneAppGetter();

        // Resolve pane app definition
        const appDef = getPaneApp(appId);
        if (!appDef) {
            if (import.meta.dev) {
                console.warn(
                    `[multiPane] newPaneForApp: Pane app "${appId}" not registered`
                );
            }
            return;
        }

        // Reserve capacity before awaiting app-owned initialization. Without a
        // reservation, concurrent launches can all pass the same pane-limit
        // check and overfill the workspace.
        if (
            panes.value.length + pendingPaneCreations.value >=
            maxPanes.value
        )
            return;
        pendingPaneCreations.value++;
        const workspaceGeneration = workspaceReadGeneration;

        // Create pane skeleton
        const pane: PaneState = {
            id: genId(),
            mode: appId,
            threadId: '',
            documentId: opts.initialRecordId,
            messages: [],
            validating: false,
        };

        try {
            // If createInitialRecord is provided and no initialRecordId, call it
            if (!opts.initialRecordId && appDef.createInitialRecord) {
                const result = await appDef.createInitialRecord({
                    app: appDef,
                });
                if (result && result.id) {
                    pane.documentId = result.id;
                }
            }

            // Synchronous pane additions may have consumed the reserved slot.
            if (workspaceGeneration !== workspaceReadGeneration ||
                !multiplePanesAllowed.value || panes.value.length >= maxPanes.value) return;

            // Push pane and activate
            const prevIndex = activePaneIndex.value;
            panes.value.push(pane);
            const newIndex = panes.value.length - 1;
            setActive(newIndex);

            // Fire existing pane open hook
            void hooks.doAction('ui.pane.open:action:after', {
                pane,
                index: newIndex,
                previousIndex: prevIndex === newIndex ? undefined : prevIndex,
            });

            if (import.meta.dev) {
                try {
                    console.debug('[multiPane] newPaneForApp:created', {
                        appId,
                        paneId: pane.id,
                        recordId: pane.documentId,
                        index: newIndex,
                    });
                } catch {
                    /* intentionally empty */
                }
            }
        } catch (error) {
            if (import.meta.dev) {
                console.error(
                    `[multiPane] newPaneForApp: createInitialRecord failed for "${appId}"`,
                    error
                );
            }
        } finally {
            pendingPaneCreations.value--;
        }
    }

    /**
     * Switch an existing pane to a specific app mode.
     * Similar to how setPaneThread switches to chat mode, this switches to an app mode.
     * @param index - The pane index to modify
     * @param appId - The pane app ID to switch to
     * @param opts - Optional configuration (e.g., recordId to use existing record or create new)
     */
    async function setPaneApp(
        index: number,
        appId: string,
        opts: { recordId?: string; isCurrent?: () => boolean } = {}
    ): Promise<void> {
        const pane = panes.value[index];
        if (disposed || !pane || opts.isCurrent?.() === false) {
            if (import.meta.dev) {
                console.warn(
                    `[multiPane] setPaneApp: Pane at index ${index} not found`
                );
            }
            return;
        }

        // App factories share the same ownership as chat loads and direct
        // document updates. Only the latest selection can publish its result.
        const workspaceGeneration = workspaceReadGeneration;
        const loadGeneration = (paneLoadGenerations.get(pane.id) ?? 0) + 1;
        paneLoadGenerations.set(pane.id, loadGeneration);
        const isCurrent = () => !disposed && workspaceGeneration === workspaceReadGeneration &&
            paneLoadGenerations.get(pane.id) === loadGeneration && panes.value.includes(pane) &&
            opts.isCurrent?.() !== false;

        // Get pane app getter (module is already bundled statically)
        const getPaneApp = ensurePaneAppGetter();

        // Resolve pane app definition
        const appDef = getPaneApp(appId);
        if (!appDef) {
            // Restored apps can register after the shell mounts. Preserve the
            // resource so PaneUnknown renders until its component is available.
            pane.mode = appId;
            pane.documentId = opts.recordId;
            pane.threadId = "";
            pane.pendingThreadId = undefined;
            pane.messages = [];
            if (import.meta.dev) {
                console.warn(
                    `[multiPane] setPaneApp: Pane app "${appId}" not registered`
                );
            }
            return;
        }

        // Store old values for hooks
        const oldMode = pane.mode;

        // If no recordId provided and app has createInitialRecord, create new record
        let recordId = opts.recordId;
        if (!recordId && appDef.createInitialRecord) {
            try {
                const result = await appDef.createInitialRecord({
                    app: appDef,
                });
                if (result && result.id) {
                    recordId = result.id;
                }
            } catch (error) {
                if (import.meta.dev) {
                    console.error(
                        `[multiPane] setPaneApp: createInitialRecord failed for "${appId}"`,
                        error
                    );
                }
                if (isCurrent()) throw error;
                return;
            }
        }

        if (!isCurrent()) return;
        // Update pane to app mode
        pane.mode = appId;
        pane.documentId = recordId;
        pane.threadId = '';
        pane.pendingThreadId = undefined;
        pane.messages = [];

        // Fire hook if mode changed
        if (oldMode !== appId) {
            try {
                void hooks.doAction('ui.pane.open:action:after', {
                    pane,
                    index: panes.value.indexOf(pane),
                    previousIndex: panes.value.indexOf(pane), // Same pane, just mode changed
                });
            } catch (e) {
                // Hook errors should not abort pane switch
                if (import.meta.dev) {
                    console.error('[multiPane] setPaneApp: Hook error', e);
                }
            }
        }

        if (import.meta.dev) {
            try {
                console.debug('[multiPane] setPaneApp:switched', {
                    appId,
                    paneId: pane.id,
                    recordId,
                    index,
                    oldMode,
                });
            } catch {
                /* intentionally empty */
            }
        }
    }

    /**
     * Update pane properties safely (maintains reactivity)
     */
    function updatePane(index: number, updates: Partial<PaneState>) {
        const pane = panes.value[index];
        if (disposed || !pane) return;

        const changesResource = 'mode' in updates || 'threadId' in updates || 'documentId' in updates;
        if (changesResource || 'pendingThreadId' in updates) pane.historyPreview = undefined;
        if (changesResource) {
            paneLoadGenerations.set(pane.id, (paneLoadGenerations.get(pane.id) ?? 0) + 1);
        }

        // Update properties while maintaining Vue reactivity
        Object.assign(pane, updates);

        if (import.meta.dev) {
            console.debug('[multiPane] updatePane', { index, updates });
        }
    }

    function getPaneIndexById(paneId: string): number {
        return panes.value.findIndex((pane) => pane.id === paneId);
    }

    function getPaneById(paneId: string): PaneState | undefined {
        const index = getPaneIndexById(paneId);
        return index >= 0 ? panes.value[index] : undefined;
    }

    const api: UseMultiPaneApi = {
        panes,
        activePaneIndex,
        activePaneId,
        canAddPane,
        newWindowTooltip,
        addPane,
        closePane,
        swapAdjacentPanes,
        setActive,
        focusPrev,
        focusNext,
        setPaneThread,
        loadMessagesFor,
        ensureAtLeastOne,
        newPaneForApp,
        setPaneApp,
        updatePane,
        getPaneIndexById,
        getPaneById,
        getPaneWidth,
        handleResize,
        persistPaneWidths: persistWidths,
        recalculateWidthsForContainer,
        paneWidths,
    };

    // Expose globally so plugins (message action handlers etc.) can interact.
    // This is intentionally lightweight; if multiple instances are created the latest wins.
    try {
        setGlobalMultiPaneApi(api);
    } catch {
        /* intentionally empty */
    }

    // Clean up global reference on scope disposal to prevent memory leaks
    if (getCurrentScope()) {
        onScopeDispose(() => {
            disposed = true;
            workspaceReadGeneration++;
            paneLoadGenerations.clear();
            if (getGlobalMultiPaneApi() === api) {
                setGlobalMultiPaneApi(undefined);
            }
        });
    }

    // Width restoration removed - useLocalStorage handles it automatically

    return api;
}

export type { PaneState as MultiPaneState };
