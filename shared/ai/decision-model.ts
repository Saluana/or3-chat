import { policyString } from '../config/operator-policy';
import { z } from 'zod';
import { isOpenAiModel } from '../openai/models';
import { OPENAI_DECISIONS_MODEL } from '../openai/decisions';

export const DEFAULT_OPENROUTER_DECISION_MODEL = policyString('ai.defaultModels.openRouterDecision', '~typesafe/jev-latest');
export const OpenRouterDecisionModelSchema = z.string().max(128).regex(/^~?[\w.-]+\/[\w.-]+(?::free)?$/);

export function decisionModelFor(fastModel: string, openRouterModel = DEFAULT_OPENROUTER_DECISION_MODEL) {
    return isOpenAiModel(fastModel) ? OPENAI_DECISIONS_MODEL
        : OpenRouterDecisionModelSchema.parse(openRouterModel);
}

export function matchesDecisionModel(resolved: unknown, requested: string) {
    if (typeof resolved !== 'string') return false;
    if (resolved === requested) return true;
    const base = requested.replace(/:free$/, '');
    if (base.startsWith('~') && base.endsWith('-latest')) {
        const family = base.slice(1, base.length - '-latest'.length);
        const id = (base === requested ? resolved : resolved.replace(/:free$/, '')).replace(/^~/, '');
        if (id.startsWith(family + '-'))
            return /^(?:latest|v?\d+(?:\.\d+)*)(?:-\d{8})?$/.test(id.slice(family.length + 1));
        // Liquid places the minor version before the optional variant (d1.3-ultra).
        const liquid = /^(liquid\/d\d+)(?:\.\d+)+(-ultra)?(?:-\d{8})?$/.exec(id);
        return !!liquid && liquid[1] + (liquid[2] ?? '') === family;
    }
    return resolved === base || resolved.startsWith(base + '-') && /^\d{8}(?::free)?$/.test(resolved.slice(base.length + 1));
}
