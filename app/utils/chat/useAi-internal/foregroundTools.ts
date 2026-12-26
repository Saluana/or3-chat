import type { ToolCall } from '../types';

// All plugins share the same slots. An exclusive call waits for earlier work
// and prevents later calls overtaking it. Never race the same ledger entry.
const MAX_PARALLEL_CALLS = 5;
type Journal = (phase: 'start' | 'finish', write: () => Promise<void>) => Promise<void>;

export async function runForegroundTools(
    calls: ToolCall[],
    parallel: (call: ToolCall) => boolean,
    execute: (call: ToolCall, index: number, journal: Journal) => Promise<void>,
) {
    // Each write snapshots the entire assistant. Serialize snapshot creation
    // as well as the write, while allowing the actual handlers to overlap.
    let tail = Promise.resolve();
    let failure: { error: unknown } | undefined;
    const stop = (error: unknown) => { failure ??= { error }; };
    const journal: Journal = (phase, write) => {
        const result = tail.then(() => {
            if (failure && phase === 'start') throw failure.error;
            return write();
        });
        tail = result.catch(stop);
        return result;
    };

    let next = 0;
    while (next < calls.length) {
        const ids = new Set<string>();
        let end = next;
        while (end < calls.length) {
            const call = calls[end]!;
            if (ids.has(call.id) || !parallel(call)) break;
            ids.add(call.id);
            end++;
        }
        if (end === next) end++; // One exclusive call.
        const worker = async () => {
            while (!failure && next < end) {
                const index = next++;
                try { await execute(calls[index]!, index, journal); }
                catch (error) { stop(error); }
            }
        };
        // Drain submitted calls before finalizing a failed or cancelled stream.
        await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_CALLS, end - next) }, worker));
        if (failure) throw failure.error;
    }
}
