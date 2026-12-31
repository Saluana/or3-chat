import type { MediaKind } from './types';
import { readResponseJsonWithIdleDeadline } from '../openrouter/deadlines';

type Parameter = { type: string; values?: (string | number)[]; min?: number; max?: number; min_edge?: number; max_pixels?: number };
type Parameters = Record<string, Parameter>;
export interface MediaModel {
    id: string;
    canonicalSlug?: string;
    name: string;
    created: number;
    inputs: string[];
    required: string[];
    frames: string[];
    inlineVideo: boolean;
    audio?: 'automatic' | 'optional' | 'unavailable';
    parameters: Parameters;
}
interface CatalogRow {
    id: string; name: string; created: number;
    canonical_slug?: string;
    input_modalities?: { type: string }[];
    output_modalities?: { type: string; supported_parameters?: Parameters }[];
    supported_parameters?: Parameters;
    required_input_modalities?: string[];
    supported_frame_images?: string[];
    supported_tasks?: string[];
    generate_audio?: boolean;
}

export const modelOption = {
    type: 'string', maxLength: 180, pattern: '^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.:-]+$',
    description: 'Exact ID from search_media_models. Always search and pass it for a named model. Omit for the saved default.',
};
export const commonOptions = {
    model: modelOption,
    resolution: { type: 'string', maxLength: 16, pattern: '^[0-9]+([.][0-9]+)?[Kkp]?$' },
    aspectRatio: { type: 'string', maxLength: 20, pattern: '^(auto|[0-9.]+:[0-9.]+)$' },
    quality: { type: 'string', maxLength: 32 },
    seed: { type: 'integer', minimum: 0, maximum: 2147483647 },
};

const idPattern = new RegExp(modelOption.pattern);
export function normalizeCatalog(kind: MediaKind, rows: (CatalogRow | null)[]): MediaModel[] {
    const models: MediaModel[] = [];
    for (const row of rows) {
        if (!row?.id || !idPattern.test(row.id)) continue;
        const output = row.output_modalities?.find(o => o.type === kind);
        // Top-level flags like seed:true describe availability. The output
        // descriptor gives the actual argument type and bounds.
        const parameters = { ...row.supported_parameters, ...output?.supported_parameters };
        const format = parameters.output_format;
        if (kind === 'image' && format?.values?.length) {
            const values = format.values.filter(v => ['jpeg', 'webp', 'png'].includes(String(v)));
            if (!values.length) continue;
            parameters.output_format = { ...format, values };
        }
        const required = row.required_input_modalities ?? [];
        const inlineVideo = row.id.startsWith('google/gemini-omni-');
        if (required.includes('audio') || (required.includes('video') && !inlineVideo)) continue;
        // Even the Seed endpoint advertises 1K, but it rejects outputs below
        // 3,686,400 pixels. Leave automatic sizing to the provider.
        if (row.id === 'bytedance-seed/seedream-4.5' && parameters.resolution?.values) {
            parameters.resolution = { ...parameters.resolution,
                values: parameters.resolution.values.filter(value => value !== '1K') };
        }
        if (row.supported_tasks?.length) parameters.task = { type: 'enum', values: row.supported_tasks };
        // A capability flag alone does not mean the provider accepts a switch.
        // For example, Muse Video 2 generates sound but rejects generate_audio=false.
        const audio = parameters.generate_audio ? 'optional' : row.generate_audio ? 'automatic' : 'unavailable';
        models.push({ id: row.id, canonicalSlug: row.canonical_slug, name: row.name || row.id, created: row.created || 0, parameters,
            // The catalog lists video inputs but not their transport. OpenRouter's
            // Reference URLs contract permits inline clips only for Gemini Omni.
            inlineVideo, ...(kind === 'video' && { audio }),
            inputs: row.input_modalities?.map(input => input.type) ?? [],
            required, frames: row.supported_frame_images ?? [] });
    }
    if (!models.length) throw new Error('OpenRouter returned no ' + kind + ' models.');
    return models.sort((a, b) => b.created - a.created);
}

// Public metadata only. A failed fetch must never poison later searches.
export function cachedCatalog() {
    type Entry = { until: number; value: Promise<MediaModel[]>; refresh?: Promise<MediaModel[]> };
    const cache = new Map<string, Entry>();
    return (key: string, load: () => Promise<MediaModel[]>) => {
        const hit = cache.get(key);
        const now = Date.now();
        // Refresh during the last 30s of freshness. Paid submissions must
        // never use expired model limits, even when the refresh fails.
        if (hit && hit.until > now + 30_000) return hit.value;
        if (hit?.refresh) return hit.until > now ? hit.value : hit.refresh;
        const value = load().then(rows => {
            if (cache.get(key)?.refresh === value)
                cache.set(key, { until: Date.now() + 5 * 60_000, value });
            return rows;
        }, error => {
            if (cache.get(key)?.refresh === value) {
                if (hit && hit.until > Date.now()) delete hit.refresh;
                else cache.delete(key);
            }
            throw error;
        });
        if (hit && hit.until > now) {
            hit.refresh = value;
            void value.catch(() => {});
            return hit.value;
        }
        if (!hit && cache.size >= 16) cache.delete(cache.keys().next().value!);
        cache.set(key, { until: 0, value, refresh: value });
        return value;
    };
}

const cached = cachedCatalog();
export function publicCatalog(kind: MediaKind, base: string) {
    const url = base + '/' + kind + 's/models';
    return cached(url, async () => {
        const response = await fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000) });
        if (!response.ok) throw new Error('OpenRouter catalog HTTP ' + response.status);
        const data = await readResponseJsonWithIdleDeadline<{ data: CatalogRow[] }>(response, { maxBytes: 16 * 1024 * 1024 });
        return normalizeCatalog(kind, data.data);
    });
}

export function selectModel(rows: MediaModel[], id: string): MediaModel {
    const found = rows.find(row => row.id === id) ?? rows.find(row => row.canonicalSlug === id);
    if (!found) throw new Error('Model unavailable: ' + id + '. Use search_media_models. Do not substitute another model.');
    return found;
}

const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '');
export function searchModels(kind: MediaKind, rows: MediaModel[], query = '', provider = '', offset = 0) {
    const terms = query.toLowerCase().split(/\s+/).filter(t => !['the', 'of', 'latest', 'newest', 'version'].includes(t)).map(normalize);
    const matches = rows.filter(row => {
        const text = normalize(row.id + ' ' + row.name + ' ' + (row.canonicalSlug ?? ''));
        return (!provider || normalize(row.id.split('/')[0]!) === normalize(provider))
            && terms.every(term => text.includes(term));
    });
    const exact = matches.findIndex(row => row.id === query);
    if (exact > 0) matches.unshift(...matches.splice(exact, 1));
    const page = matches.slice(offset, offset + 6);
    const providers = Object.create(null) as Record<string, unknown[]>;
    for (const model of page) {
        const group = model.id.split('/')[0]!;
        const rules = modelRules(kind, model);
        const parameters = Object.fromEntries(Object.entries(rules.options).map(([name, param]) => [
            name, param.values ?? (param.min != null || param.max != null ? param : param.type),
        ]));
        (providers[group] ??= []).push({ ...model, parameters, actions: rules.actions, ...('actionRules' in rules && rules.actionRules && { actionRules: rules.actionRules }), references: rules.references });
    }
    return { total: matches.length, nextOffset: offset + page.length < matches.length ? offset + page.length : null,
        maxCombinedReferenceMiB: 20, providers };
}

const optionFields = {
    resolution: 'resolution', aspectRatio: 'aspect_ratio', duration: 'duration', seed: 'seed',
    quality: 'quality', background: 'background', outputFormat: 'output_format', generateAudio: 'generate_audio',
};

// Report the same tool argument names and limits that admission will check.
export function toolOptions(parameters: Parameters) {
    const options: Parameters = {};
    for (const [key, field] of Object.entries(optionFields)) {
        const param = parameters[field];
        if (!param) continue;
        if (key === 'duration') options[key] = param.values
            ? { ...param, values: param.values.map(Number).filter(v => Number.isInteger(v) && v >= 1 && v <= 20) }
            : { ...param, min: Math.max(1, param.min ?? 1), max: Math.min(20, param.max ?? 20) };
        else if (key === 'seed') options[key] = { ...param, min: Math.max(0, param.min ?? 0),
            max: Math.min(param.max ?? Infinity, commonOptions.seed.maximum) };
        else options[key] = param;
    }
    return options;
}

export const MAX_IMAGE_REFERENCES = 4;

export function modelRules(kind: MediaKind, model: MediaModel) {
    const { id, name, inputs, required, frames, inlineVideo, parameters } = model;
    const refs = parameters.input_references;
    const max = inputs.includes('image') || refs ? Math.min(MAX_IMAGE_REFERENCES, refs?.max ?? MAX_IMAGE_REFERENCES) : 0;
    const actions = required.includes('audio') || (required.includes('video') && !inlineVideo) ? []
        : kind === 'image' && max > 0 ? ['generate', 'edit']
        : inlineVideo && parameters.task?.values ? parameters.task.values : ['generate'];
    const guidance = frames.includes('first_frame')
        ? 'Animate with firstFrame. Use lastFrame only if listed. Use references separately for subject or style.'
        : max ? 'Use references for image guidance. Exact opening frames are unavailable.' : 'Image guidance is unavailable.';
    const extension = kind === 'video' && actions.includes('extend') ? {
        extend: { source: 'one private MP4', duration: 'added seconds', omit: ['aspectRatio', 'resolution'],
            options: Object.fromEntries(Object.entries(toolOptions(parameters))
                .filter(([key]) => key !== 'aspectRatio' && key !== 'resolution')) },
    } : undefined;
    return { kind, model: id, name, inputs, required, options: toolOptions(parameters), actions,
        ...(extension && { actionRules: extension }),
        references: { ...refs, min: refs?.min ?? 0, max, providerMax: refs?.max ?? null },
        maxCombinedReferenceMiB: 20,
        ...(kind === 'video' ? { frames, inlineVideo, audio: model.audio, requiresHostedVideo: inputs.includes('video') && !inlineVideo,
            note: guidance + ' Omit generateAudio unless audio is optional and the user specifies sound. max is the OR3 limit. A null providerMax means the provider limit is unknown. Edit and extend require a single inline source MP4. Hosted clips and audio inputs are unavailable.' }
            : { note: 'Omit resolution unless requested. For editing use the first reference as source. One raster image per call.' }),
    };
}

export function checkReferenceSize(model: MediaModel, width?: number, height?: number) {
    const limits = model.parameters.input_references;
    if (!width || !height || !limits) return;
    if (limits.min_edge && Math.min(width, height) < limits.min_edge)
        throw new Error(model.id + ' needs a reference at least ' + limits.min_edge + ' pixels on each side.');
    if (limits.max_pixels && width * height > limits.max_pixels)
        throw new Error(model.id + ' accepts references up to ' + limits.max_pixels + ' pixels.');
}

export function checkCapabilities(model: MediaModel, args: Record<string, unknown>) {
    const { parameters, id } = model;
    const count = Array.isArray(args.references) ? args.references.length : 0;
    const refs = parameters.input_references;
    const invalid = (field: string) => { throw new Error(id + ' does not support this ' + field + '. Check get_media_model_rules.'); };
    if ((refs && (count < (refs.min ?? 0) || count > (refs.max ?? 16))) ||
        (count && !refs && !model.inputs.includes('image'))) invalid('reference count');
    if (args.firstFrame && !model.frames.includes('first_frame')) invalid('first frame');
    if (args.lastFrame && !model.frames.includes('last_frame')) invalid('last frame');
    if ((args.source || args.videoReference) && !model.inputs.includes('video')) invalid('video input');
    if ((args.source || args.videoReference) && !model.inlineVideo)
        throw new Error(id + ' requires a hosted video URL. For a private MP4 choose an inlineVideo model.');
    if (model.required.includes('audio')) invalid('request without audio');
    if (model.required.includes('video') && !args.source && !args.videoReference) invalid('request without a source clip');
    if (model.required.includes('image') && !count && !args.firstFrame) invalid('request without an image');
    const options = toolOptions(parameters);
    for (const key of Object.keys(optionFields)) {
        const value = args[key];
        if (value === undefined) continue;
        const param = options[key];
        if (param?.values && !param.values.some(option => option === value))
            throw new Error(id + ' supports ' + key + ' values ' + param.values.join(', ') + '. Choose a supported value or omit it.');
        if (!param || (typeof value === 'number' && (value < (param.min ?? -Infinity) || value > (param.max ?? Infinity)))) invalid(key);
    }
    if (args.source && !parameters.task?.values?.some(value => value === args.action)) invalid('video task');
    if (args.appendTo && parameters.task?.values && !parameters.task.values.includes('generate')) invalid('video task');
}
