import { countTokensApprox } from './tokens';
import { sha256Hex } from '~~/shared/runtime-crypto';
import { buildOpenRouterRequestBody, prepareOpenRouterRequest, type OpenRouterStreamParams } from './openrouterStream';
import { readRequestUsage } from '~~/shared/chat/compaction';
import { estimateMeasuredChatRequest } from '~~/shared/chat/request-usage';
import { admitChatContext, ChatContextAdmissionError } from '~~/shared/chat/context-budget';
import { encodeProviderRequest } from '~~/shared/ai/provider-body';

import type { LossyRequestPreview } from '~~/shared/chat/context-budget';
export type { LossyRequestPreview } from '~~/shared/chat/context-budget';
interface Scope { db: object; generation: number; threadId?: string; sourceFingerprint?: string }
type Body = ReturnType<typeof buildOpenRouterRequestBody>;
const previews = new WeakMap<LossyRequestPreview, { scope: Scope; original: string; policy: string;
    messages: Body['messages']; omission: { version: 1; omitted_positions: number[]; original_digest: string; candidate_digest: string; protected_digest: string } }>();
async function digest(value: unknown) {
    return sha256Hex(JSON.stringify(value));
}
function policyKey(params: OpenRouterStreamParams) {
    const { measuredUsage: _usage, ...policy } = params.contextPolicy ?? {};
    return JSON.stringify(policy);
}

/** An inspection outcome to show beside the composer, not an internal failure. */
export class LossyRequestUnavailableError extends Error {
    override readonly name = 'LossyRequestUnavailableError';
}

/** Explicit inspection only. Normal sends never enter this omission path. */
export async function prepareLossyRequest(params: OpenRouterStreamParams, scope: Scope): Promise<LossyRequestPreview> {
    const body = buildOpenRouterRequestBody(params); const latestUser = body.messages.findLastIndex((row) => row.role === 'user');
    if (latestUser < 0) throw new Error('An explicit lossy request must contain its latest user message.');
    const groups: { positions: number[]; protected: boolean }[] = [];
    let turn: { positions: number[]; protected: boolean } | undefined;
    for (let position = 0; position < body.messages.length; position++) {
        const row = body.messages[position]!;
        if (row.role === 'system' && position < latestUser) {
            groups.push({ positions: [position], protected: true });
        } else if (row.role === 'user') {
            // Keep the protected suffix under one owner. Its complete tool
            // pairs may reuse IDs from earlier, independently removable turns.
            turn = { positions: [position], protected: position === latestUser }; groups.push(turn);
        } else if (turn) turn.positions.push(position);
        else groups.push({ positions: [position], protected: true });
    }
    // A system row between a call and result is protected independently; it
    // must not split their containing user turn into separate omissions.
    const owners = new Map(groups.flatMap((group) => group.positions.map((position) => [position, group] as const)));
    const calls = new Map<string, number[]>(); const results = new Map<string, number[]>();
    for (let position = 0; position < body.messages.length; position++) {
        const row = body.messages[position]!;
        for (const call of Array.isArray(row.tool_calls) ? row.tool_calls : []) if (typeof call.id === 'string') calls.set(call.id, [...calls.get(call.id) ?? [], position]);
        if (row.role === 'tool' && typeof row.tool_call_id === 'string') results.set(row.tool_call_id, [...results.get(row.tool_call_id) ?? [], position]);
    }
    for (const id of new Set([...calls.keys(), ...results.keys()])) {
        const callOwners = (calls.get(id) ?? []).map(position => owners.get(position)!);
        const resultOwners = (results.get(id) ?? []).map(position => owners.get(position)!);
        const associated = new Set([...callOwners, ...resultOwners]);
        // IDs may recur across requests. Require exactly one matching pair
        // in every affected turn, keeping ambiguous or cross-turn rows intact.
        if (callOwners.length !== associated.size || resultOwners.length !== associated.size ||
            callOwners.some((owner, index) => owner !== resultOwners[index])) {
            for (const group of associated) group.protected = true;
        }
    }
    for (const group of groups) if (!group.protected && !group.positions.some((position) => body.messages[position]?.role === 'assistant')) group.protected = true;
    // Number only removable turns. A protected row can sit inside a turn,
    // so always filter by original position, never by a message offset.
    const removal = new Map<number, number>();
    let eligible = 0;
    for (const group of groups) {
        if (group.protected) continue;
        eligible++;
        for (const position of group.positions) removal.set(position, eligible);
    }
    // A matching measured prefix can make a single candidate fit between
    // failures. Only skip candidates once even the current one is too short
    // to match. Unrecognized usage and project pruning stay sequential.
    const usage = params.contextPolicy?.measuredUsage;
    const prefixLength = usage == null ? Infinity : readRequestUsage(usage)?.prefix_message_count ?? 0;
    let lower = 0;
    let upper = eligible;
    let count = 0;
    for (;;) {
        if (params.signal?.aborted) throw new DOMException('Lossy inspection canceled.', 'AbortError');
        const keep = (position: number) => (removal.get(position) ?? Infinity) > count;
        const messages = body.messages.filter((_row, position) => keep(position));
        try {
            const admitted = await prepareOpenRouterRequest({ ...params, orMessages: messages });
            if (!params.contextPolicy) throw new Error('Lossy inspection requires a captured context policy.');
            const providerBody = encodeProviderRequest(admitted);
            const { messages: admittedMessages, ...configuration } = providerBody;
            const estimate = await estimateMeasuredChatRequest({ model: providerBody.model, messages: admittedMessages,
                tools: providerBody.tools, modalities: providerBody.modalities, configuration,
                usage: params.contextPolicy.measuredUsage, countText: countTokensApprox });
            const admission = admitChatContext({ ...params.contextPolicy, inputTokens: estimate.input_tokens, estimate,
                requestedCompletionTokens: params.contextPolicy.requestedCompletionTokens ?? params.maxCompletionTokens });
            if (!admission.ok) throw new ChatContextAdmissionError(admission);
            if (count > lower) {
                upper = count;
                count = Math.floor((lower + upper) / 2);
                continue;
            }
            const omitted = body.messages.flatMap((row, position) => keep(position) ? [] : [{ position, role: row.role,
                excerpt: Array.from(Array.isArray(row.content) ? JSON.stringify(row.content) : row.content ?? '').slice(0, 200).join('') }]);
            if (!omitted.length) throw new LossyRequestUnavailableError('This request fits without omissions. Send the full request.');
            const [originalDigest, candidateDigest, protectedDigest] = await Promise.all([digest(body), digest(messages),
                digest(groups.filter((group) => group.protected).flatMap((group) => group.positions.map((position) => body.messages[position])))]);
            const preview = Object.freeze({ input_tokens: estimate.input_tokens,
                effective_context_tokens: admission.budget.effective_context_tokens,
                reply_tokens: admission.budget.available_completion_tokens, omitted_message_count: omitted.length,
                omitted_turn_count: count,
                omitted_messages: Object.freeze(omitted.map((row) => Object.freeze(row))), original_digest: originalDigest,
                candidate_digest: candidateDigest, protected_digest: protectedDigest });
            previews.set(preview, { scope: { ...scope }, original: originalDigest, policy: policyKey(params),
                messages: structuredClone(messages), omission: { version: 1, omitted_positions: omitted.map((row) => row.position),
                    original_digest: originalDigest, candidate_digest: candidateDigest, protected_digest: protectedDigest } });
            return preview;
        } catch (error) {
            if (!(error instanceof ChatContextAdmissionError) || error.code !== 'context_full') throw error;
            if (count === eligible) throw new LossyRequestUnavailableError('The protected prompt, summary and latest user message do not fit. Edit the request or choose a larger model.');
            // For ordinary text, removing a whole turn only subtracts input
            // tokens. Try one removal first, then bisect the remaining range.
            const failure = error.admission;
            const monotone = params.contextPolicy && !params.projectContext && messages.length < prefixLength
                && failure.code === 'context_full' && failure.estimate.basis === 'estimated' && failure.estimate.media_cost === 'none';
            lower = count + 1;
            count = monotone && count > 0 ? Math.floor((lower + upper) / 2) : lower;
        }
    }
}

/** Consume the exact reviewed candidate once. A changed source/configuration requires a new inspection. */
export async function confirmLossyRequest(preview: LossyRequestPreview, params: OpenRouterStreamParams, scope: Scope) {
    const record = previews.get(preview); previews.delete(preview);
    if (!record || record.scope.db !== scope.db || record.scope.generation !== scope.generation
        || record.scope.threadId !== scope.threadId || record.scope.sourceFingerprint !== scope.sourceFingerprint
        || record.policy !== policyKey(params) || record.original !== await digest(buildOpenRouterRequestBody(params))) {
        throw new Error('The request changed after inspection. Inspect its omissions again before sending.');
    }
    await prepareOpenRouterRequest({ ...params, orMessages: record.messages });
    return { messages: structuredClone(record.messages), omission: structuredClone(record.omission) };
}
