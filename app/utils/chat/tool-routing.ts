import { useRuntimeConfig } from '#imports';
import type { ORContentPart } from '~/core/auth/openrouter-build';
import type { Message } from '~/db';
import { getDb, getWorkspaceGeneration, type Or3DB } from '~/db/client';
import { readChatToolPreferences } from '~/utils/chat/tool-preferences';
import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import { openAiKeyHeaders } from '~/core/auth/useOpenAiKey';
import type { CapturedContextPreference } from '~/composables/chat/useAiSettings';
import { updateMessageRecord } from '~/utils/chat/useAi-internal/persistence';
import type { OpenRouterMessage, StoredMessage } from '~/utils/chat/useAi-internal/types';
import type { ToolCallInfo } from './uiMessages';
import type { ToolDefinition, ToolExecutionContext } from '~/utils/chat/types';
import type { useToolRegistry } from '~/utils/chat/tool-registry';
import { isReadOnlyTool, toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import { isOpenAiModel } from '~~/shared/openai/models';
import { CONNECTOR_TOOL_PREFIX } from '~~/shared/chat/connector-tool-names';
import { cloudConnectorBindingEquals } from '~~/shared/chat/cloud-connectors';
import { contextAdmissionFailureReason } from '~~/shared/chat/context-budget';
import { TOOL_ROUTING_TOOL, TOOL_ROUTING_PREFIX, TOOL_DECIDER_TIMEOUT_MS, toolDecisionInput,
    toolDecisionResult, decideToolActions, parseToolRoutingCall, readToolRouting, isRoutableTool, routingCategory,
    describeRoutingAction, summarizeRoutingAction, rankRoutingActions, routingDescription, routingLookupResult,
    recentlyCalledRoutingActions, isRoutingDiscovery, directRoutingConnectorTools, readDiscoveredToolNames, unknownRoutedAction,
    invalidRoutingCall, emptyRoutingSearch, type ToolRoutingAdmission, type ToolRoutingRecord } from '~~/shared/chat/tool-routing';

const category = (tool: ToolDefinition) => routingCategory(tool.function.name, tool.ui?.category);
const describe = (tool: ToolDefinition) => describeRoutingAction(tool, category(tool), tool.ui?.label);
const isConnector = (tool: ToolDefinition) => tool.function.name.startsWith(CONNECTOR_TOOL_PREFIX);
const textParts = (content: OpenRouterMessage['content']) => typeof content === 'string' ? [content]
    : Array.isArray(content) ? content.flatMap(part => part.type === 'text' && typeof part.text === 'string' ? [part.text] : []) : [];

export function removeSavedRoutingHint(messages: OpenRouterMessage[], hint: string | undefined) {
    const latest = messages.findLast(message => message.role === 'user');
    if (!hint || !latest || !Array.isArray(latest.content) || !textParts(latest.content).includes(hint)) return messages;
    const content = latest.content.filter(part => part.type !== 'text' || part.text !== hint);
    return messages.map(message => message === latest ? { ...message, content } : message);
}

export async function prepareToolRouting(options: {
    db: Or3DB; threadId: string; user: Message; workspaceId?: string;
    messages: OpenRouterMessage[]; tools: ToolDefinition[]; apiKey: string | null; signal: AbortSignal;
    preference: CapturedContextPreference; registry: ReturnType<typeof useToolRegistry>; background: boolean;
    discoveryOnly?: boolean; decisionRequest?: string; admit: (messages: OpenRouterMessage[], directTools?: ToolDefinition[]) => Promise<unknown>;
}) {
    const { db, threadId, user, workspaceId, messages, registry, signal, preference } = options;
    const generation = getWorkspaceGeneration();
    const assertCurrent = () => {
        signal.throwIfAborted();
        if (db !== getDb() || generation !== getWorkspaceGeneration())
            throw new DOMException('Chat request cancelled.', 'AbortError');
    };
    const config = useRuntimeConfig().public as { ssrAuthEnabled?: boolean; openRouter?: { baseUrl?: string } };
    const candidates = options.tools.filter(tool => isRoutableTool(tool.function.name));
    async function available(current = candidates) {
        const verifyOffers = config.ssrAuthEnabled === true && current.some(isConnector);
        const offers = verifyOffers ? await import('~/utils/connectors/cloud-client')
            .then(({ readCloudConnectorOffers }) => readCloudConnectorOffers(threadId, signal)).catch(() => undefined) : undefined;
        const prefs = await readChatToolPreferences(db, threadId);
        assertCurrent();
        const allowed = new Map(registry.getEnabledDefinitions({ workspaceId: workspaceId ?? null, threadId }, prefs)
            .map(tool => [tool.function.name, tool]));
        return current.filter(tool => {
            if (verifyOffers && isConnector(tool)) {
                const offer = offers?.[tool.function.name];
                if (!offer || !cloudConnectorBindingEquals(offer, tool.ui?.cloudConnector)) return false;
            }
            if (options.background && tool.runtime === 'server') return true;
            const live = allowed.get(tool.function.name);
            return !!live && toolDefinitionEquals(live, tool) &&
                cloudConnectorBindingEquals(live.ui?.cloudConnector, tool.ui?.cloudConnector);
        });
    }

    const previous = await db.messages.where('thread_id').equals(threadId)
        .filter(row => row.role === 'user' && !row.deleted && row.id !== user.id && row.index <= user.index).toArray();
    assertCurrent();
    const known = new Set(previous.flatMap(row => readToolRouting(row.data)?.known ?? []));
    // Background discovery is saved in the canonical tool transcript and can
    // be reused by a foreground or background follow-up.
    const searches = new Set(messages.flatMap(message => message.role === 'assistant' && Array.isArray(message.tool_calls)
        ? (message.tool_calls as ({ id: string; function?: { name: string; arguments?: string } } | null)[]).flatMap(call =>
            call?.function && isRoutingDiscovery({ function: call.function }) ? [call.id] : []) : []));
    const recent = recentlyCalledRoutingActions(messages);
    for (const message of messages) {
        if (message.role === 'tool' && typeof message.tool_call_id === 'string' && searches.has(message.tool_call_id)) {
            for (const name of textParts(message.content).flatMap(readDiscoveredToolNames)) known.add(name);
        }
    }
    // A saved unsent turn already has a routing decision. Reuse it on recovery.
    const saved = readToolRouting(user.data);
    const record: ToolRoutingRecord = saved && !saved.hint ? saved : { hint: '', known: [], noTool: false };
    for (const name of record.known) known.add(name);
    const persist = async () => {
        assertCurrent();
        await updateMessageRecord(db, user.id, { data: { tool_routing: { ...record, known: [...record.known] } } },
            user as StoredMessage, row => !!row && row.thread_id === threadId && row.role === 'user' && !row.deleted && row.clock >= user.clock);
        assertCurrent();
    };
    const latest = messages.findLast(message => message.role === 'user');
    let providerMessages = messages;
    let directTools: ToolDefinition[] = [];
    if (latest && !options.discoveryOnly && (!saved || saved.hint)) {
        const ready = await available();
        const smallConnectorCatalog = options.background ? [] : directRoutingConnectorTools(ready);
        if (smallConnectorCatalog.length) {
            try {
                await options.admit(messages, smallConnectorCatalog);
                assertCurrent();
                directTools = smallConnectorCatalog;
            } catch (error) {
                if (contextAdmissionFailureReason(error) !== 'context_full') throw error;
            }
        }
        const actionsByName = new Map(ready.map(tool => [tool.function.name, tool]));
        const direct = new Set(directTools.map(tool => tool.function.name));
        const forDecision = !saved && options.decisionRequest
            ? rankRoutingActions(ready.filter(tool => !direct.has(tool.function.name)).map(describe), options.decisionRequest, recent).slice(0, 100)
            : [];
        const input = toolDecisionInput.safeParse({
            request: options.decisionRequest,
            // Stored user-role history does not distinguish redacted composer
            // text from project context, pasted blocks, or other additions.
            recentRequests: [],
            actions: forDecision.map(action => `${action.category} — ${action.label}: ${routingDescription(action.description)}`.slice(0, 320)),
        });
        let decision: ReturnType<typeof toolDecisionResult.parse> | undefined;
        let stillReady = ready;
        if (!saved && input.success) {
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(TOOL_DECIDER_TIMEOUT_MS)]);
            try {
                const openAi = isOpenAiModel(preference.fastModel);
                if (config.ssrAuthEnabled || openAi) {
                    const session = config.ssrAuthEnabled ? getCachedSessionContext() : null;
                    const account = session?.authenticated && session.user?.id && workspaceId && session.workspace?.id === workspaceId
                        ? { 'x-or3-account': JSON.stringify([session.provider, session.user.id, workspaceId]) } : undefined;
                    const headers = config.ssrAuthEnabled ? account : await openAiKeyHeaders(preference.fastModel);
                    assertCurrent();
                    if (headers && Object.keys(headers).length) {
                        const response = await fetch('/api/openrouter/route-tools', {
                            method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: deadline,
                            headers: { 'content-type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT, ...headers },
                            body: JSON.stringify({ state: input.data, decisionModel: preference.decisionModel,
                                ...(!config.ssrAuthEnabled ? { model: preference.fastModel } : {}) }),
                        });
                        if (response.ok) decision = toolDecisionResult.safeParse((await response.json()).decision).data;
                    }
                } else if (options.apiKey) {
                    const result = await decideToolActions(input.data, { apiKey: options.apiKey, fastModel: preference.fastModel,
                        decisionModel: preference.decisionModel, baseUrl: config.openRouter?.baseUrl, signal: deadline });
                    decision = toolDecisionResult.safeParse(result).data;
                }
            } catch { /* Discovery remains available when the decision model is unavailable. */ }
            stillReady = await available(ready);
            directTools = directTools.filter(tool => stillReady.includes(tool));
        }
        const visible = messages.flatMap(message => message.role === 'tool' ? textParts(message.content)
            : message.role === 'user' ? textParts(message.content).filter(text => text.startsWith(TOOL_ROUTING_PREFIX)) : []);
        const selected = saved ? stillReady.filter(tool => saved.known.includes(tool.function.name) && !direct.has(tool.function.name))
            : (decision?.selected ?? []).flatMap(index => {
                const action = forDecision[index];
                const tool = action && actionsByName.get(action.name);
                return tool && stillReady.includes(tool) ? [tool] : [];
            }).filter(tool => {
                const name = tool.function.name;
                return !known.has(name) || (!recent.includes(name) && !visible.some(text => text.includes(name)));
            });
        const actions = selected.map(tool => summarizeRoutingAction(describe(tool)));
        record.noTool = saved?.noTool ?? decision?.noTool === true;
        if (actions.length) {
            const content = latest.content;
            const parts: ORContentPart[] = Array.isArray(content) ? content as ORContentPart[]
                : typeof content === 'string' ? [{ type: 'text', text: content }] : [];
            const hint = TOOL_ROUTING_PREFIX + ' Actions for this turn: ' + JSON.stringify(actions);
            const candidate = messages.map(message => message === latest
                ? { ...message, content: [...parts, { type: 'text' as const, text: hint }] } : message);
            // Discovery remains available if these optional details cannot fit.
            try {
                await options.admit(candidate, directTools);
                assertCurrent();
                record.hint = hint;
                record.known = actions.map(action => action.name);
                providerMessages = candidate;
            } catch (error) {
                if (contextAdmissionFailureReason(error) !== 'context_full') throw error;
            }
        }
        for (const name of record.known) known.add(name);
        await persist();
    } else if (!saved && options.discoveryOnly) {
        // Preserve the exact confirmed omission candidate on initial recovery.
        await persist();
    }

    function isReadOnly(call: ReturnType<typeof parseToolRoutingCall>) {
        return call?.action === 'find' || call?.action === 'describe' || (call?.action === 'call' &&
            isReadOnlyTool(candidates.find(tool => tool.function.name === call.name)));
    }

    async function discover(json: string) {
        const call = parseToolRoutingCall(json);
        if (!call || call.action === 'call') return invalidRoutingCall;
        return routingLookupResult(call, (await available()).map(describe), recent);
    }

    async function replayDiscovery(json: string, result: string) {
        const names = readDiscoveredToolNames(result);
        if (!names.length) return result;
        const call = parseToolRoutingCall(json);
        if (!call || call.action === 'call') return invalidRoutingCall;
        const live = new Map((await available(candidates.filter(tool => names.includes(tool.function.name))))
            .map(tool => [tool.function.name, describe(tool)]));
        if (call.action === 'describe') return routingLookupResult(call, [...live.values()]);
        const actions = names.flatMap(name => {
            const action = live.get(name);
            return action ? [summarizeRoutingAction(action)] : [];
        });
        return actions.length ? JSON.stringify({ actions }) : emptyRoutingSearch;
    }

    async function execute(json: string, context: ToolExecutionContext, discovery?: string) {
        const result = (text: string) => ({ result: text, toolName: TOOL_ROUTING_TOOL, timedOut: false });
        const call = parseToolRoutingCall(json);
        if (!call) return result(invalidRoutingCall);
        if (call.action === 'call') {
            const definition = (await available()).find(tool => tool.function.name === call.name);
            if (!definition || !known.has(call.name)) return result(unknownRoutedAction);
            return registry.executeTool(call.name, JSON.stringify(call.arguments), context, { definition });
        }
        const discoveryResult = discovery ?? await discover(json);
        const added = readDiscoveredToolNames(discoveryResult).filter(name => !known.has(name));
        if (added.length) {
            record.known = [...record.known, ...added].slice(-384);
            await persist();
            for (const name of added) known.add(name);
        }
        return result(discoveryResult);
    }

    const ready = options.background ? await available() : [];
    const admission: ToolRoutingAdmission | undefined = options.background ? {
        known: ready.filter(tool => known.has(tool.function.name)).slice(0, 384).map(tool => tool.function.name),
        categories: Object.fromEntries(ready.map(tool => [tool.function.name, category(tool)])),
    } : undefined;
    return { messages: providerMessages, admission, directTools, revalidateDirectTools: () => available(directTools),
        execute, discover, replayDiscovery, isReadOnly };
}

export function toolCallForDisplay(call: ToolCallInfo): ToolCallInfo | undefined {
    if (call.name !== TOOL_ROUTING_TOOL) return call;
    const routed = parseToolRoutingCall(call.args);
    if (routed?.action !== 'call' || call.result === unknownRoutedAction) return;
    return { ...call, name: routed.name, args: JSON.stringify(routed.arguments) };
}
