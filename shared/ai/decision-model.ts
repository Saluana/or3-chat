import { policyString } from '../config/operator-policy';
import { z } from 'zod';
import { isOpenAiModel } from '../openai/models';
import { OPENAI_DECISIONS_MODEL } from '../openai/decisions';

export const DEFAULT_OPENROUTER_DECISION_MODEL = policyString('ai.defaultModels.openRouterDecision', '~perplexity/pplx-decider-latest');
export const OpenRouterDecisionModelSchema = z.string().max(128).regex(/^~?[\w.-]+\/[\w.-]+(?::free)?$/);

export function decisionModelFor(fastModel: string, openRouterModel = DEFAULT_OPENROUTER_DECISION_MODEL) {
    return isOpenAiModel(fastModel) ? OPENAI_DECISIONS_MODEL
        : OpenRouterDecisionModelSchema.parse(openRouterModel);
}

export function matchesDecisionModel(resolved: unknown, requested: string) {
    if (typeof resolved !== 'string') return false;
    if (resolved === requested) return true;
    if (requested === '~perplexity/pplx-decider-latest')
        return /^~?perplexity\/pplx-decider-(?:latest|v\d+(?:\.\d+)*)(?:-\d{8})?$/.test(resolved);
    const base = requested.replace(/:free$/, '');
    return resolved === base || resolved.startsWith(base + '-') && /^\d{8}(?::free)?$/.test(resolved.slice(base.length + 1));
}
