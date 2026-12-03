import { useRuntimeConfig } from '#imports';
import type { CapturedContextPreference } from '~/composables/chat/useAiSettings';
import { getDefaultPromptId } from '~/composables/chat/useDefaultPrompt';
import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { openAiKeyHeaders } from '~/core/auth/useOpenAiKey';
import { getPrompt, listPrompts, type PromptRecord } from '~/db/prompts';
import { isOpenAiModel } from '~~/shared/openai/models';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import { decideSystemPrompt, promptDecisionResult, PROMPT_DECISION_DESCRIPTION_CHARS, PROMPT_DECISION_REQUEST_CHARS,
    PROMPT_DECISION_MAX_PROMPTS, PROMPT_DECISION_TIMEOUT_MS } from '~~/shared/chat/prompt-routing';
import { DEFAULT_PROMPT_SELECTION, DISABLED_PROMPT_SELECTION, promptJsonToString } from './prompt-utils';

export async function selectFirstMessagePrompt(options: {
    request: string; masterPrompt: string; apiKey: string | null; workspaceId?: string;
    preference: Pick<CapturedContextPreference, 'fastModel' | 'decisionModel'>;
    signal: AbortSignal; isCurrent: () => boolean;
}): Promise<string | undefined> {
    const { preference, isCurrent } = options;
    const request = options.request.trim().slice(0, PROMPT_DECISION_REQUEST_CHARS);
    if (!request || !isCurrent()) return;
    const [library, defaultId] = await Promise.all([listPrompts(PROMPT_DECISION_MAX_PROMPTS), getDefaultPromptId()]);
    if (!isCurrent()) return;
    const prompts = library.filter(prompt => !prompt.deleted && prompt.id !== DEFAULT_PROMPT_SELECTION && prompt.id !== DISABLED_PROMPT_SELECTION)
        .slice(0, PROMPT_DECISION_MAX_PROMPTS);
    const defaultPrompt = defaultId ? prompts.find(prompt => prompt.id === defaultId) ?? await getPrompt(defaultId) : undefined;
    const describe = (prompt: PromptRecord) => [prompt.title.slice(0, 120), prompt.tags.join(', ').slice(0, 120),
        promptJsonToString(prompt.content)].filter(Boolean).join('\n').slice(0, PROMPT_DECISION_DESCRIPTION_CHARS) || 'Untitled prompt';
    const state = { request, prompts: prompts.map(describe), defaultPrompt: defaultPrompt && !defaultPrompt.deleted ? describe(defaultPrompt) : null,
        masterPrompt: options.masterPrompt.trim().slice(0, PROMPT_DECISION_DESCRIPTION_CHARS) };
    const config = useRuntimeConfig().public;
    const cloud = config.ssrAuthEnabled === true;
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(PROMPT_DECISION_TIMEOUT_MS)]);
    let decision: unknown;
    if (cloud || isOpenAiModel(preference.fastModel)) {
        const session = cloud ? getCachedSessionContext() : null;
        const headers = cloud
            ? session?.authenticated && session.user?.id && options.workspaceId && session.workspace?.id === options.workspaceId
                ? { 'x-or3-account': JSON.stringify([session.provider, session.user.id, options.workspaceId]) } : undefined
            : await openAiKeyHeaders(preference.fastModel);
        if (!isCurrent() || !headers || !Object.keys(headers).length) return;
        const response = await fetch('/api/openrouter/route-prompt', {
            method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
            headers: { 'content-type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT, ...headers },
            body: JSON.stringify({ state, decisionModel: preference.decisionModel, ...(!cloud ? { model: preference.fastModel } : {}) }),
        });
        if (response.ok) decision = (await response.json() as { decision?: unknown }).decision;
    } else if (options.apiKey && isCurrent()) {
        decision = await decideSystemPrompt(state, { ...preference, apiKey: options.apiKey, baseUrl: config.openRouter?.baseUrl, signal,
            beforeDispatch: async () => { if (!isCurrent()) throw new DOMException('Chat request cancelled.', 'AbortError'); } });
    }

    if (!isCurrent()) return;
    const choice = promptDecisionResult.safeParse(decision).data;
    if (choice === 'promptless') return DISABLED_PROMPT_SELECTION;
    if (typeof choice === 'number') {
        const id = prompts[choice]?.id;
        const current = id ? await getPrompt(id) : undefined;
        if (current && !current.deleted) return id;
    }
}
