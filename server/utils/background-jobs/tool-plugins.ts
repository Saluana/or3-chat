import type { DurableTool } from './durable-tools';
import { getChatJobExecution, type BackgroundJob, type BackgroundJobExecution } from './types';

type Provider = {
    enabled: (execution: BackgroundJobExecution) => boolean;
    create: (job: BackgroundJob, assertLease: () => Promise<void>) => Promise<ReadonlyMap<string, DurableTool>>;
};

// Only trusted server modules can register handlers. Admission facts live in
// private job state. Neither a model argument nor a browser runtime hint grants access.
const providers: Provider[] = [
    {
        enabled: execution => !!execution.media,
        create: async (job, assertLease) => (await import('../or-media/background')).backgroundMediaTools(job, assertLease),
    },
];

export async function createDurableTools(job: BackgroundJob, assertLease: () => Promise<void>) {
    const execution = getChatJobExecution(job);
    const tools = new Map<string, DurableTool>();
    if (!execution) return tools;
    for (const provider of providers) {
        if (!provider.enabled(execution)) continue;
        for (const [name, tool] of await provider.create(job, assertLease)) {
            if (tools.has(name) || tool.definition.function.name !== name) throw new Error('Invalid durable tool registration.');
            tools.set(name, tool);
        }
    }
    return tools;
}
