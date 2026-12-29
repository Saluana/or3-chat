import { modelIdentity, parseModelPrice } from '~~/shared/ai/model-catalog';
import type { OpenRouterModel } from '~/core/auth/models-service';

/**
 * Pure helpers powering the model catalog UI.
 *
 * Everything here is framework-free so it can be unit tested and reused by
 * both the catalog modal and any future surfaces (model pickers, dashboards).
 */

/** Remove a repeated publisher prefix from a model's display name. */
export function formatModelName(name: string): string {
    return name.replace(/ \(OpenAI key\)$/, '').replace(/^([^:]+):\s*(?=\1(?:\s|$))/i, '');
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export interface ProviderInfo {
    /** OpenRouter id prefix, e.g. "anthropic" (from `anthropic/claude-3.5`). */
    slug: string;
    /** Human readable company name, e.g. "Anthropic". */
    name: string;
    /** Full simple-icons glyph name (e.g. `simple-icons:openai`) so the icon scan bundles it. */
    icon?: string;
    /**
     * Brand color used for the glyph / monogram tile.
     * `null` means the brand is monochrome and should follow theme text color
     * (keeps black logos visible in dark mode).
     */
    color: string | null;
    /** Short monogram used on the fallback tile (defaults to first letter). */
    monogram?: string;
}

/**
 * Registry of well known OpenRouter provider prefixes.
 * Unknown slugs fall back to a prettified name + hashed-hue monogram tile.
 */
const PROVIDER_REGISTRY: Record<string, ProviderInfo> = {
    openai: { slug: 'openai', name: 'OpenAI', icon: 'simple-icons:openai', color: null },
    // Direct OpenAI models billed to the configured OpenAI key, not OpenRouter.
    '@openai': { slug: '@openai', name: 'OpenAI', icon: 'simple-icons:openai', color: null },
    anthropic: {
        slug: 'anthropic',
        name: 'Anthropic',
        icon: 'simple-icons:anthropic',
        color: '#D97757',
    },
    google: {
        slug: 'google',
        name: 'Google',
        icon: 'simple-icons:googlegemini',
        color: '#4285F4',
    },
    'x-ai': {
        slug: 'x-ai',
        name: 'xAI',
        icon: undefined,
        color: null,
        monogram: 'xAI',
    },
    'meta-llama': {
        slug: 'meta-llama',
        name: 'Meta',
        icon: 'simple-icons:meta',
        color: '#0082FB',
    },
    mistralai: {
        slug: 'mistralai',
        name: 'Mistral AI',
        icon: 'simple-icons:mistralai',
        color: '#FF7000',
    },
    cohere: {
        slug: 'cohere',
        name: 'Cohere',
        icon: undefined,
        color: '#39594D',
        monogram: 'C',
    },
    perplexity: {
        slug: 'perplexity',
        name: 'Perplexity',
        icon: 'simple-icons:perplexity',
        color: '#20B8CD',
    },
    deepseek: {
        slug: 'deepseek',
        name: 'DeepSeek',
        icon: 'simple-icons:deepseek',
        color: '#4D6BFE',
    },
    qwen: { slug: 'qwen', name: 'Qwen', icon: 'simple-icons:qwen', color: '#615CED' },
    alibaba: {
        slug: 'alibaba',
        name: 'Alibaba',
        icon: 'simple-icons:alibabacloud',
        color: '#FF6A00',
    },
    microsoft: {
        slug: 'microsoft',
        name: 'Microsoft',
        icon: 'simple-icons:microsoft',
        color: null,
    },
    nvidia: { slug: 'nvidia', name: 'NVIDIA', icon: 'simple-icons:nvidia', color: '#76B900' },
    amazon: {
        slug: 'amazon',
        name: 'Amazon',
        icon: 'simple-icons:amazonwebservices',
        color: '#FF9900',
    },
    openrouter: {
        slug: 'openrouter',
        name: 'OpenRouter',
        icon: 'simple-icons:openrouter',
        color: null,
    },
    huggingface: {
        slug: 'huggingface',
        name: 'Hugging Face',
        icon: 'simple-icons:huggingface',
        color: '#FF9D00',
    },
    ibm: { slug: 'ibm', name: 'IBM', icon: 'simple-icons:ibm', color: '#0F62FE' },
    databricks: {
        slug: 'databricks',
        name: 'Databricks',
        icon: 'simple-icons:databricks',
        color: '#FF3621',
    },
    snowflake: {
        slug: 'snowflake',
        name: 'Snowflake',
        icon: 'simple-icons:snowflake',
        color: '#29B5E8',
    },
    bytedance: {
        slug: 'bytedance',
        name: 'ByteDance',
        icon: 'simple-icons:bytedance',
        color: '#325AB4',
    },
    baidu: { slug: 'baidu', name: 'Baidu', icon: 'simple-icons:baidu', color: '#2932E1' },
    minimax: {
        slug: 'minimax',
        name: 'MiniMax',
        icon: 'simple-icons:minimax',
        color: null,
    },
    moonshotai: {
        slug: 'moonshotai',
        name: 'Moonshot AI',
        icon: undefined,
        color: null,
        monogram: 'K',
    },
    'z-ai': {
        slug: 'z-ai',
        name: 'Z.ai',
        icon: undefined,
        color: null,
        monogram: 'Z',
    },
    ai21: {
        slug: 'ai21',
        name: 'AI21 Labs',
        icon: undefined,
        color: null,
        monogram: 'A21',
    },
    liquid: {
        slug: 'liquid',
        name: 'Liquid AI',
        icon: undefined,
        color: null,
        monogram: 'L',
    },
    nousresearch: {
        slug: 'nousresearch',
        name: 'Nous Research',
        icon: undefined,
        color: null,
        monogram: 'N',
    },
    '01-ai': {
        slug: '01-ai',
        name: '01.AI',
        icon: undefined,
        color: null,
        monogram: '01',
    },
    inflection: {
        slug: 'inflection',
        name: 'Inflection',
        icon: undefined,
        color: '#5B3DF5',
        monogram: 'Pi',
    },
    reka: {
        slug: 'reka',
        name: 'Reka AI',
        icon: undefined,
        color: null,
        monogram: 'R',
    },
    thudm: {
        slug: 'thudm',
        name: 'Zhipu AI',
        icon: undefined,
        color: '#3B5BFD',
        monogram: 'GLM',
    },
    allenai: {
        slug: 'allenai',
        name: 'Allen AI',
        icon: undefined,
        color: '#F05237',
        monogram: 'AI2',
    },
    inception: {
        slug: 'inception',
        name: 'Inception',
        icon: undefined,
        color: null,
        monogram: 'In',
    },
    arcee: {
        slug: 'arcee-ai',
        name: 'Arcee AI',
        icon: undefined,
        color: null,
        monogram: 'A',
    },
};

/** Extract the provider prefix from a model id (`anthropic/claude-3.5` → `anthropic`). */
export function getProviderSlug(model: Pick<OpenRouterModel, 'id'>): string {
    // OpenRouter alias slugs (`~openai/gpt-luna-latest`) belong to the
    // provider after the `~`, not to a separate "~openai" provider.
    const id = (model.id || '').replace(/^~+/, '');
    const idx = id.indexOf('/');
    return (idx === -1 ? id : id.slice(0, idx)).toLowerCase();
}

const companyNames: Record<string, string> = {
    'aion-labs': 'Aion Labs',
    'bytedance-seed': 'ByteDance Seed',
    cognitivecomputations: 'Cognitive Computations',
    'ibm-granite': 'IBM Granite',
    inclusionai: 'inclusionAI',
    'inference-net': 'Inference.net',
    kt: 'KT',
    'particle-ai': 'Particle AI',
    'prism-ml': 'PrismML',
    radixark: 'RadixArk',
    rekaai: 'Reka AI',
    ricursiveai: 'Ricursive AI',
    sao10k: 'Sao10K',
    scaledown: 'ScaleDown',
    stepfun: 'StepFun',
    thedrummer: 'TheDrummer',
    thinkingmachines: 'Thinking Machines',
    tngtech: 'TNG Technology Consulting',
    typesafe: 'TypeSafe',
};

function prettifySlug(slug: string): string {
    return slug
        .split(/[-_]/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ');
}

/** Resolve display info for any provider slug (registry hit or graceful fallback). */
export function getProviderInfo(slug: string): ProviderInfo {
    const hit = PROVIDER_REGISTRY[slug];
    if (hit) return hit;
    return {
        slug,
        name: companyNames[slug] ?? (prettifySlug(slug) || 'Unknown'),
        icon: undefined,
        color: null,
        monogram: (slug.charAt(0) || '?').toUpperCase(),
    };
}

export function getModelProvider(model: Pick<OpenRouterModel, 'id'>): ProviderInfo {
    return getProviderInfo(getProviderSlug(model));
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

export interface ModelCapabilities {
    /** Accepts image input. */
    vision: boolean;
    /** Non-text input or output beyond images (audio, video, file...). */
    multimodal: boolean;
    /** Produces image output. */
    imageOutput: boolean;
    /** Embedding model. */
    embedding: boolean;
    /** Function / tool calling. */
    tools: boolean;
    /** JSON / structured output support. */
    json: boolean;
    /** Reasoning effort support. */
    reasoning: boolean;
    /** Context window >= 128k tokens. */
    longContext: boolean;
    /** Both prompt and completion pricing are zero. */
    free: boolean;
    /** Cheap enough for high-volume use (<= $0.30 / 1M combined). */
    costEffective: boolean;
    /** Known open-weights family (llama, qwen, deepseek, ...). */
    openWeights: boolean;
    /** Released within the last ~45 days. */
    isNew: boolean;
    /** Upstream moderation enabled. */
    moderated: boolean;
}

const OPEN_WEIGHTS_RE =
    /llama|qwen|deepseek|gemma|mistral|mixtral|phi-|glm|kimi|gpt-oss|yi-|granite|minimax|olmo|dbrx|command-r|nova-lite|nova-micro|nova-pro|hermes|dolphin|nous|solar|exaone|mamba|falcon|stable-|openchat|wizardlm|vicuna|orca|mytho|toppy|l3\.|goliath|magnum|rocinante|midnight|sao10k|lumimaid|agnai|eva-|blossom|wayfarer|magnum|starcoder|codestral|devstral/i;

export function getContextLength(m: OpenRouterModel): number {
    return m.top_provider?.context_length ?? m.context_length ?? 0;
}

const parsePrice = parseModelPrice;

function totalPrice(model: OpenRouterModel): number | null {
    const input = parsePrice(model.pricing?.prompt);
    const output = parsePrice(model.pricing?.completion);
    return input !== null && output !== null ? input + output : null;
}

function comparePrices(a: OpenRouterModel, b: OpenRouterModel, descending: boolean): number {
    const first = totalPrice(a); const second = totalPrice(b);
    if (first === null) return second === null ? 0 : 1;
    if (second === null) return -1;
    return descending ? second - first : first - second;
}

export function getInputPrice(m: OpenRouterModel): number {
    return parsePrice(m.pricing?.prompt) ?? 0;
}

export function getOutputPrice(m: OpenRouterModel): number {
    return parsePrice(m.pricing?.completion) ?? 0;
}

/**
 * Request gating, unlike `getCapabilities().vision`: only explicit catalog
 * input modalities without "image" refuse images. Unknown models keep them.
 */
export function acceptsImageInput(
    m: { architecture?: { input_modalities?: unknown } | null } | null | undefined
): boolean {
    const inputs = m?.architecture?.input_modalities;
    return !Array.isArray(inputs) || inputs.length === 0 || inputs.includes('image');
}

export function acceptsAudioInput(model: { architecture?: { input_modalities?: unknown } | null } | null | undefined): boolean {
    const modalities = model?.architecture?.input_modalities;
    return Array.isArray(modalities) && modalities.includes('audio');
}

export function acceptsVideoInput(model: Parameters<typeof acceptsAudioInput>[0]): boolean {
    const modalities = model?.architecture?.input_modalities;
    return Array.isArray(modalities) && modalities.includes('video');
}

export function unsupportedImageInputMessage(modelName: string): string {
    return `${modelName} can't read images. Choose a model that accepts images, or remove the image to send this message.`;
}

export function getCapabilities(m: OpenRouterModel): ModelCapabilities {
    const inputMods = m.architecture?.input_modalities ?? ['text'];
    const outputMods = m.architecture?.output_modalities ?? ['text'];
    const params = m.supported_parameters ?? [];
    const price = totalPrice(m);
    const ctx = getContextLength(m);

    const nonTextMods = [...inputMods, ...outputMods].filter((x) => x !== 'text');
    const idAndName = `${m.id} ${m.name}`;

    const embedding =
        outputMods.includes('embeddings') ||
        inputMods.includes('embeddings') ||
        /\bembed/i.test(m.id);

    const createdMs = (m.created ?? 0) * 1000;
    const isNew =
        createdMs > 0 && Date.now() - createdMs < 45 * 24 * 60 * 60 * 1000;

    return {
        vision: inputMods.includes('image'),
        multimodal: nonTextMods.length > 0,
        imageOutput: outputMods.includes('image'),
        embedding,
        tools: params.includes('tools'),
        json:
            params.includes('response_format') ||
            params.includes('structured_outputs'),
        reasoning:
            !!m.reasoning ||
            params.includes('reasoning') ||
            params.includes('include_reasoning'),
        longContext: ctx >= 128_000,
        free: price === 0,
        costEffective: price !== null && price > 0 && price * 1_000_000 <= 0.3,
        openWeights: OPEN_WEIGHTS_RE.test(idAndName),
        isNew,
        moderated: !!m.top_provider?.is_moderated,
    };
}

// ---------------------------------------------------------------------------
// Badges & "best for" tags
// ---------------------------------------------------------------------------

export interface ModelBadge {
    label: string;
    /**
     * Visual tone mapped to a Nuxt UI badge color. Not `info`: OR3 themes map
     * it to a surface container, so an info badge label is invisible.
     */
    tone: 'primary' | 'success' | 'warning' | 'neutral';
}

/**
 * Derive at most `max` salient badges for a model, ordered by importance.
 * Shown on catalog rows ("Long context", "Free", ...).
 */
export function getModelBadges(m: OpenRouterModel, max = 2): ModelBadge[] {
    const caps = getCapabilities(m);
    const badges: ModelBadge[] = [];

    if (caps.free) badges.push({ label: 'Free', tone: 'success' });
    if (caps.isNew) badges.push({ label: 'New', tone: 'primary' });
    if (caps.reasoning) badges.push({ label: 'Reasoning', tone: 'primary' });
    if (caps.longContext) badges.push({ label: 'Long context', tone: 'neutral' });
    if (caps.costEffective)
        badges.push({ label: 'Cost effective', tone: 'success' });
    if (caps.openWeights) badges.push({ label: 'Open weights', tone: 'neutral' });
    if (caps.vision && !caps.imageOutput)
        badges.push({ label: 'Vision', tone: 'neutral' });
    if (caps.imageOutput) badges.push({ label: 'Image gen', tone: 'neutral' });

    return badges.slice(0, Math.max(1, max));
}

/** "Best for" tags shown in the detail panel (derived from capabilities). */
export function getBestForTags(m: OpenRouterModel): string[] {
    const caps = getCapabilities(m);
    const tags: string[] = [];

    if (caps.reasoning) tags.push('Complex reasoning');
    if (caps.tools) tags.push('Agents & tools');
    if (caps.vision) tags.push('Image analysis');
    if (caps.longContext) tags.push('Long documents');
    if (caps.json) tags.push('Structured output');
    if (caps.embedding) tags.push('Semantic search');
    if (caps.imageOutput) tags.push('Image generation');
    if (caps.free || caps.costEffective) tags.push('High volume');
    if (tags.length === 0) tags.push('Everyday chat');

    return tags.slice(0, 5);
}

// ---------------------------------------------------------------------------
// Filtering & sorting
// ---------------------------------------------------------------------------

export type CatalogScope = 'all' | 'favorites' | 'recent' | 'pinned';

export type CapabilityFilter =
    | 'all'
    | 'text'
    | 'vision'
    | 'tools'
    | 'reasoning'
    | 'free'
    | 'embedding'
    | 'long-context'
    | 'image-output'
    | 'json';

export type CatalogSort =
    | 'recommended'
    | 'name'
    | 'price-asc'
    | 'price-desc'
    | 'input-price'
    | 'output-price'
    | 'context-desc'
    | 'newest';

export function matchesCapability(
    m: OpenRouterModel,
    filter: CapabilityFilter
): boolean {
    if (filter === 'all') return true;
    return matchesDerivedCapability(getCapabilities(m), filter);
}

function matchesDerivedCapability(
    caps: ModelCapabilities,
    filter: CapabilityFilter
): boolean {
    switch (filter) {
        case 'text':
            return !caps.multimodal && !caps.embedding;
        case 'vision':
            return caps.vision;
        case 'tools':
            return caps.tools;
        case 'reasoning':
            return caps.reasoning;
        case 'free':
            return caps.free;
        case 'embedding':
            return caps.embedding;
        case 'long-context':
            return caps.longContext;
        case 'image-output':
            return caps.imageOutput;
        case 'json':
            return caps.json;
        default:
            return true;
    }
}

export function sortModels(
    models: OpenRouterModel[],
    sort: CatalogSort
): OpenRouterModel[] {
    if (sort === 'recommended') return models;
    const copy = models.slice();
    switch (sort) {
        case 'name':
            copy.sort((a, b) =>
                (a.name || a.id).localeCompare(b.name || b.id)
            );
            break;
        case 'price-asc':
            copy.sort((a, b) => comparePrices(a, b, false));
            break;
        case 'price-desc':
            copy.sort((a, b) => comparePrices(a, b, true));
            break;
        case 'input-price':
        case 'output-price': {
            const field = sort === 'input-price' ? 'prompt' : 'completion';
            copy.sort((a, b) => (parsePrice(a.pricing?.[field]) ?? Infinity) - (parsePrice(b.pricing?.[field]) ?? Infinity));
            break;
        }
        case 'context-desc':
            copy.sort((a, b) => getContextLength(b) - getContextLength(a));
            break;
        case 'newest':
            copy.sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
            break;
    }
    return copy;
}

export interface ProviderCount {
    slug: string;
    info: ProviderInfo;
    count: number;
}

/** Sidebar category row with pre-computed count. */
export interface CatalogCategoryEntry {
    key: CapabilityFilter;
    label: string;
    icon: string;
    count: number;
}

/** Derive capabilities once per model for this set of category counts. */
export function countByCapability(
    models: readonly OpenRouterModel[],
    categories: readonly Omit<CatalogCategoryEntry, 'count'>[]
): CatalogCategoryEntry[] {
    const entries = categories.map((category) => ({ ...category, count: 0 }));
    for (const model of models) {
        const caps = getCapabilities(model);
        for (const entry of entries) {
            if (matchesDerivedCapability(caps, entry.key)) entry.count++;
        }
    }
    return entries;
}

/** Count models per provider, sorted descending by count then name. */
export function countByProvider(models: OpenRouterModel[]): ProviderCount[] {
    const map = new Map<string, number>();
    for (const m of models) {
        const slug = getProviderSlug(m);
        map.set(slug, (map.get(slug) ?? 0) + 1);
    }
    return [...map.entries()]
        .map(([slug, count]) => ({ slug, info: getProviderInfo(slug), count }))
        .sort((a, b) => b.count - a.count || a.info.name.localeCompare(b.info.name));
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

// The catalog uses USD for every visible card. Reuse its immutable formatter
// across recycled rows without retaining an unbounded cache of currency inputs.
let usdPriceFormatter: Intl.NumberFormat | undefined;

/**
 * Format a per-token price into a "per 1M tokens" currency string.
 * Accepts numbers or numeric strings. Defaults to USD.
 */
export function formatPerMillion(raw: unknown, currency = 'USD'): string {
    const perToken = parsePrice(raw);
    if (perToken === null) return '—';
    const perMillion = perToken * 1_000_000;
    if (perMillion > 0 && perMillion < 0.000001) return '<$0.000001';
    if (!Number.isFinite(perMillion)) return '—';
    try {
        const options: Intl.NumberFormatOptions = {
            style: 'currency',
            currency,
            maximumFractionDigits: perMillion > 0 && perMillion < 0.01 ? 6 : 2,
        };
        const formatter = currency === 'USD' && options.maximumFractionDigits === 2
            ? usdPriceFormatter ??= new Intl.NumberFormat('en-US', options)
            : new Intl.NumberFormat('en-US', options);
        return formatter.format(perMillion);
    } catch {
        return `$${perMillion.toFixed(2)}`;
    }
}

/** 200000 → "200K", 1000000 → "1M", 32768 → "32.8K". */
export function formatTokenCount(n: number): string {
    if (!n || n <= 0) return '—';
    // 1,048,576 rounds to 1.0; show it as 1M like a round 1,000,000.
    const short = (v: number) => v.toFixed(1).replace(/\.0$/, '');
    if (n >= 1_000_000) return `${short(n / 1_000_000)}M`;
    if (n >= 1_000) return `${short(n / 1_000)}K`;
    return `${n}`;
}

/** "text+image → text" style modality summary. */
export function formatModalities(m: OpenRouterModel): string {
    const input = (m.architecture?.input_modalities ?? ['text']).join(' + ');
    const output = (m.architecture?.output_modalities ?? ['text']).join(' + ');
    return `${capitalize(input)} → ${capitalize(output)}`;
}

function capitalize(s: string): string {
    return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Unix seconds → "Apr 2024" (model release date). */
export function formatReleaseDate(created?: number): string | null {
    if (!created) return null;
    const d = new Date(created * 1000);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
}

/** Platform filters describe the connection, independently of the model maker. */
export function countByPlatform(models: OpenRouterModel[]): ProviderCount[] {
    const counts = new Map<string, ProviderCount>();
    for (const model of models) {
        const identity = modelIdentity(model);
        const entry = counts.get(identity.platform) ?? { slug: identity.platform, info: getProviderInfo(identity.platform), count: 0 };
        entry.count++; counts.set(identity.platform, entry);
    }
    return [...counts.values()].sort((a, b) => a.info.name.localeCompare(b.info.name));
}
export function modelSearchText(model: OpenRouterModel): string {
    const identity = modelIdentity(model);
    const caps = getCapabilities(model);
    return [model.id, model.canonical_slug, model.name, model.description, identity.platformName,
        getProviderInfo(identity.maker).name, caps.vision && 'vision images pictures', caps.tools && 'tools function calling',
        caps.reasoning && 'reasoning thinking', caps.json && 'json structured output', caps.free && 'free']
        .filter(Boolean).join(' ').toLowerCase();
}
export function isChatModel(model: OpenRouterModel): boolean {
    const output = model.architecture?.output_modalities;
    return !getCapabilities(model).embedding && (!output || output.includes('text') || output.includes('image'));
}

interface ToolAlternative {
    model: OpenRouterModel;
    sameMaker: boolean;
    hasPrice: boolean;
    priceDifference: number;
}

function preferAlternative(candidate: ToolAlternative, best: ToolAlternative): boolean {
    if (candidate.sameMaker !== best.sameMaker) return candidate.sameMaker;
    if (candidate.hasPrice !== best.hasPrice) return candidate.hasPrice;
    return candidate.priceDifference < best.priceDifference;
}

/**
 * The one model to offer when the chosen model can't use plugins or connectors:
 * same maker first, then the closest known price, then catalog order.
 * `usable` decides access (connected platform, workspace policy, attachments).
 */
export function findToolCapableAlternative(
    models: readonly OpenRouterModel[],
    current: OpenRouterModel,
    usable: (model: OpenRouterModel) => boolean,
): OpenRouterModel | undefined {
    const maker = modelIdentity(current).maker;
    const price = totalPrice(current);
    const currentId = modelIdentity(current).routeId;
    let best: ToolAlternative | undefined;
    for (const model of models) {
        if (modelIdentity(model).routeId === currentId || !getCapabilities(model).tools
            || !isChatModel(model) || !usable(model)) continue;
        const candidatePrice = totalPrice(model);
        const candidate = {
            model,
            sameMaker: modelIdentity(model).maker === maker,
            hasPrice: candidatePrice !== null,
            priceDifference: price === null || candidatePrice === null ? 0 : Math.abs(candidatePrice - price),
        };
        if (!best || preferAlternative(candidate, best)) best = candidate;
    }
    return best?.model;
}
