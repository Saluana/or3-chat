import { z } from 'zod';
import { openRouterCatalogLookupId } from '../openrouter/selection';
import { modelIdentity } from './model-catalog';

export const WORKSPACE_MODELS_KEY = 'chat.models';
export const WORKSPACE_MODEL_CHOICES_KEY = 'chat.modelChoices';
const modelId = z.string().trim().min(1).max(256);
const selectionSchema = z.object({
    platforms: z.array(z.enum(['openrouter', 'openai'])).max(2),
    makers: z.array(modelId).max(256),
    models: z.array(modelId).max(2000),
}).strict().refine(s => s.platforms.length + s.makers.length + s.models.length > 0, 'Choose at least one model, company or service.');
export type ModelSelection = z.infer<typeof selectionSchema>;

const preferences = z.object({
    pinned: z.array(modelId).max(30),
    defaultModel: modelId.nullable(),
});
export const MODEL_NICKNAME_MAX_LENGTH = 48;
const nicknamesSchema = z.record(modelId, z.string().trim().min(1).max(MODEL_NICKNAME_MAX_LENGTH));
const choices = preferences.extend({ selection: selectionSchema.optional(), nicknames: nicknamesSchema.optional() }).strict();
export type WorkspaceModelChoices = z.infer<typeof choices>;
type Visibility = { hidden?: string[]; selection?: ModelSelection };

export function isModelHidden(policy: Visibility, id: string): boolean {
    const route = openRouterCatalogLookupId(id);
    if (policy.hidden?.some(hidden => openRouterCatalogLookupId(hidden) === route)) return true;
    const selection = policy.selection;
    if (!selection) return false;
    const { platform, maker } = modelIdentity({ id });
    return !selection.platforms.includes(platform) && !selection.makers.includes(maker)
        && !selection.models.includes(route);
}

export function modelNickname(names: WorkspaceModelChoices['nicknames'], id: string): string | undefined {
    if (!names) return undefined;
    const route = openRouterCatalogLookupId(id);
    return Object.hasOwn(names, route) ? names[route] : undefined;
}

export function availableNicknames(names: WorkspaceModelChoices['nicknames'], policy: Visibility) {
    const entries = Object.entries(names ?? {}).filter(([id, name]) => name.trim() && !isModelHidden(policy, id));
    return entries.length ? Object.fromEntries(entries.map(([id, name]) => [id, name.trim()])) : undefined;
}

function validPreferences(policy: z.infer<typeof preferences> & Visibility) {
    return !policy.pinned.some(id => isModelHidden(policy, id))
        && (!policy.defaultModel || !isModelHidden(policy, policy.defaultModel));
}

export const WorkspaceModelChoicesSchema = choices.refine(validPreferences, 'Choose a default and pins from the available models.');
export const AdminWorkspaceModelsSchema = preferences.extend({ hidden: z.array(modelId).max(1000) }).strict().refine(validPreferences);
export const WorkspaceModelsSchema = choices.extend({ hidden: z.array(modelId).max(1000) }).strict().refine(validPreferences);
export type WorkspaceModels = z.infer<typeof WorkspaceModelsSchema>;
export function emptyWorkspaceModels(): WorkspaceModels { return { hidden: [], pinned: [], defaultModel: null }; }
