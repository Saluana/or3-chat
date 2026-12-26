import type { ToolCall } from '~~/shared/ai/types';
import { toolCallFingerprint } from '~~/shared/chat/tool-ledger';
import { parseToolRoutingCall, TOOL_ROUTING_TOOL } from '~~/shared/chat/tool-routing';
import { validateToolArguments } from '~~/shared/chat/tool-schema';
import { toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import type { ToolDefinition } from '~/utils/chat/types';
import type { BackgroundJobExecution } from './types';

export type Outcome = { result: string; modelResult?: string; error?: never } | { error: string; result?: never; modelResult?: never };
export type Receipt = {
    id: string;
    fingerprint: string;
    name: string;
    startedAt: number;
    state: Record<string, unknown>;
    outcome?: Outcome;
};
export type DurableStep = {
    signal: AbortSignal;
    args: Record<string, unknown>;
    receipt: Receipt;
    records: () => readonly Receipt[];
    reserve: (claim: (rows: readonly Receipt[]) => Record<string, unknown> | undefined) => Promise<Record<string, unknown> | undefined>;
    checkpoint: (patch: Record<string, unknown>) => Promise<void>;
};
export type DurableTool = {
    definition: ToolDefinition;
    parallel?: (args: Record<string, unknown>) => boolean;
    execute: (step: DurableStep) => Promise<Outcome>;
};

export function matchesReceipt(call: ToolCall, receipt: Receipt) {
    return receipt.id === call.id && receipt.fingerprint === toolCallFingerprint(call.function.name, call.function.arguments);
}

export function resumableCall(execution: BackgroundJobExecution | undefined, id: string, fingerprint?: string) {
    const call = execution?.pendingToolCalls?.find(item => item.id === id);
    return !!call && execution?.toolReceipts?.some(receipt =>
        receipt.fingerprint === fingerprint && matchesReceipt(call, receipt)) === true;
}

// Resolve against the advertised definitions, including discovery grants. Never
// let the routing envelope itself opt a tool into parallel execution.
export function planDurableBatch(calls: ToolCall[], tools: ReadonlyMap<string, DurableTool>,
    advertised: ReadonlyMap<string, ToolDefinition>, known: ReadonlySet<string> | undefined,
    canExecute: (call: ToolCall) => boolean) {
    const batch: { call: ToolCall; tool: DurableTool; args: Record<string, unknown> }[] = [];
    for (const call of calls) {
        if (batch.length >= 5 || batch.some(item => item.call.id === call.id) || !canExecute(call)) break;
        const route = known && call.function.name === TOOL_ROUTING_TOOL ? parseToolRoutingCall(call.function.arguments) : undefined;
        if (known && (route?.action !== 'call' || !known.has(route.name))) break;
        const name = route?.action === 'call' ? route.name : call.function.name;
        const tool = tools.get(name);
        if (!tool || !toolDefinitionEquals(tool.definition, advertised.get(name))) break;
        const json = route?.action === 'call' ? JSON.stringify(route.arguments) : call.function.arguments;
        const input = validateToolArguments(json, tool.definition.function.parameters);
        if (!input.valid) break;
        const parallel = tool.parallel?.(input.value) === true;
        if (!parallel && batch.length) break;
        batch.push({ call, tool, args: input.value });
        if (!parallel) break;
    }
    return batch;
}

// One leased writer per job. A failed write poisons the queue, including any
// queued paid submissions. Already dispatched handlers drain before lease exit.
export async function runDurableBatch(batch: ReturnType<typeof planDurableBatch>, signal: AbortSignal,
    existing: Receipt[], persist: (next: Receipt[]) => Promise<void>,
    publish: (call: ToolCall, outcome: Outcome) => Promise<void>) {
    let records = existing.slice();
    let tail = Promise.resolve();
    const write = (fn: () => Promise<void>) => tail = tail.then(async () => {
        signal.throwIfAborted();
        await fn();
    });
    // Journal all starts in one leased write before any handler can run.
    // This also validates every recovered identity before dispatching siblings.
    const starts = batch.map(({ call, tool }) => {
        const prior = records.find(row => row.id === call.id);
        if (prior && !matchesReceipt(call, prior)) throw new Error('Durable tool identity conflict.');
        return prior ?? { id: call.id, name: tool.definition.function.name,
            startedAt: Date.now(), fingerprint: toolCallFingerprint(call.function.name, call.function.arguments), state: {} };
    });
    const added = starts.filter(row => !records.includes(row));
    if (added.length) await write(async () => {
        const next = [...records, ...added];
        await persist(next);
        records = next;
    });
    const settled = await Promise.allSettled(batch.map(async ({ call, tool, args }, index) => {
        let receipt: Receipt = starts[index]!;
        const commit = async (patch: Record<string, unknown>, outcome?: Outcome) => {
            const next = { ...receipt, state: { ...receipt.state, ...patch }, outcome };
            const updated = records.map(row => row.id === next.id ? next : row);
            if (!updated.includes(next)) updated.push(next);
            await persist(updated);
            records = updated;
            receipt = next;
        };
        const save = (patch: Record<string, unknown>, outcome?: Outcome) => write(() => commit(patch, outcome));
        const outcome = receipt.outcome ?? await tool.execute({
            signal, args, receipt, records: () => records, checkpoint: patch => save(patch),
            async reserve(claim) {
                let patch: Record<string, unknown> | undefined;
                await write(async () => {
                    patch = claim(records);
                    if (patch) await commit(patch);
                });
                return patch;
            },
        });
        if (!receipt.outcome) await save({}, outcome);
        await write(() => publish(call, outcome));
        return outcome;
    }));
    const outcomes = new Map<string, Outcome>();
    for (const [index, result] of settled.entries()) {
        if (result.status === 'rejected') throw result.reason;
        outcomes.set(batch[index]!.call.id, result.value);
    }
    return outcomes;
}
