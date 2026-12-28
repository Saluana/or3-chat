import { z } from 'zod';

const name = z.string().trim().min(1).max(256);
export const toolSpec = z.strictObject({
    name, description: z.string(), parameters: z.object({ type: z.literal('object') }).catchall(z.unknown()),
    runtime: z.enum(['client', 'server', 'hybrid']),
    plugin: z.string().optional(), revision: z.string().optional(),
});
export type ToolSpec = z.infer<typeof toolSpec>;
export const toolMode = z.enum(['ask', 'allow']);
export const toolGrant = z.strictObject({ spec: toolSpec, mode: toolMode, version: z.uuid() });
export type ToolGrant = z.infer<typeof toolGrant>;
export const toolCatalog = z.strictObject({ grants: z.array(toolGrant), server: z.array(toolSpec) });
export const toolRef = z.strictObject({ requestId: z.uuid(), callId: z.string().regex(/^[\w.-]{1,80}$/) });
export const toolInput = toolRef.extend({ name, arguments: z.record(z.string(), z.unknown()) });
export type ToolInput = z.infer<typeof toolInput>;
export const TOOL_RUNNING_MS = 120_000;
export const toolReview = toolInput.extend({
    mode: toolMode, version: z.uuid(), started: z.number(), runtime: toolSpec.shape.runtime,
    state: z.enum(['pending', 'running', 'done', 'denied', 'failed', 'uncertain']),
});
export type ToolReview = z.infer<typeof toolReview>;
export const toolOutput = z.strictObject({
    state: z.enum(['done', 'failed', 'uncertain']), result: z.string().max(32768).optional(),
});
const decision = toolRef.extend({ version: z.uuid() });
export const toolAction = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('set'), spec: toolSpec, mode: toolMode.or(z.literal('off')), previous: z.uuid().nullable() }),
    decision.extend({ action: z.literal('deny') }),
    decision.extend({ action: z.literal('claim'), mode: toolMode, remember: z.literal(true).optional() }),
    decision.extend({ action: z.literal('verify'), claim: z.uuid() }),
    decision.extend({ action: z.literal('finish'), claim: z.uuid(), output: toolOutput }),
]);
export type ToolAction = z.infer<typeof toolAction>;
export const toolResponse = z.strictObject({ args: toolInput.shape.arguments.optional(), claim: z.uuid().optional(), permission: toolGrant.optional() });
export function sameSpec(a: ToolSpec, b: ToolSpec) {
    return JSON.stringify(toolSpec.parse(a)) === JSON.stringify(toolSpec.parse(b));
}

export function toolOutcome(execution: { result: string | null; timedOut: boolean; error?: string }): z.infer<typeof toolOutput> {
    if (execution.timedOut) return { state: 'uncertain' };
    if (execution.error || execution.result === null) return { state: 'failed' };
    // A result is indivisible. Never publish truncated JSON or retry an executed operation.
    if (new TextEncoder().encode(JSON.stringify(execution.result)).length > 32768) return { state: 'uncertain' };
    return { state: 'done', result: execution.result };
}
