import { resolveImageBudget } from './model-catalog';
import { openAiApiUrl } from '~~/shared/openai/models';
import { PORTABLE_IMAGE_QUALITIES, PORTABLE_IMAGE_SIZES } from '~~/packages/plugin-sdk/src/portable-image-options';
import { DEFAULT_CONTAINMENT_BUDGETS } from '~~/shared/plugins/isolation/budgets';
import type { WorkspaceSettingsStore } from '../../../admin/stores/types';
import { readBoundedBody } from '../connections/bounded-body';
import { reservePersistentPluginAiSpend, settlePersistentPluginAiSpend } from './persistent-budget-ledger';

const MODEL = 'gpt-image-2.6-flare';
export const OPENAI_IMAGE_ROUTE = '@openai/' + MODEL;
const REQUEST_KEYS = new Set(['model', 'prompt', 'references', 'size', 'quality']);
const SUPPORTED_SIZES = new Set<string>(Object.values(PORTABLE_IMAGE_SIZES).flat());
const SUPPORTED_QUALITIES = new Set<string>(PORTABLE_IMAGE_QUALITIES);
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function failure(message: string, rpcCode = 'unavailable') {
    return Object.assign(new Error(message), { rpcCode });
}

function jpegDimensions(bytes: Buffer): { width: number; height: number } | undefined {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return;
    for (let offset = 2; offset + 4 < bytes.length;) {
        if (bytes[offset++] !== 0xff) return;
        while (bytes[offset] === 0xff) offset++;
        const marker = bytes[offset++];
        if (marker === 0xda || offset + 2 > bytes.length) return;
        const length = bytes.readUInt16BE(offset);
        if (length < 2 || offset + length > bytes.length) return;
        if ((marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && length >= 8) {
            return { height: bytes.readUInt16BE(offset + 3), width: bytes.readUInt16BE(offset + 5) };
        }
        offset += length;
    }
}

function referenceBytes(data: unknown): Uint8Array<ArrayBuffer> {
    if (typeof data === 'string' && data.length > 0 && data.length <= 72_000 && /^[A-Za-z0-9+/]+={0,2}$/u.test(data)) {
        const bytes = Buffer.from(data, 'base64');
        const size = jpegDimensions(bytes);
        if (size && size.width > 0 && size.height > 0 && size.width <= 1024 && size.height <= 1024) {
            return new Uint8Array(bytes);
        }
    }
    throw failure('Each reference must be a JPEG up to 1024 pixels per edge and 54 KB.', 'invalid-envelope');
}

function providerError(status: number) {
    if (status === 401 || status === 403) return failure('The configured OpenAI account could not access GPT Image. Check the key and model access.');
    if (status === 429) return failure('OpenAI is rate-limiting image generation or the account has reached its quota.');
    if (status === 400) return failure('OpenAI declined this image request. Try revising the brief or removing a reference.');
    return failure('OpenAI image generation is temporarily unavailable.');
}

export async function generatePluginImage(params: Readonly<Record<string, unknown>>, context: {
    config: unknown;
    authorize(): Promise<unknown>;
    resolveKey(): Promise<string | undefined>;
    baseUrl: string;
    store: WorkspaceSettingsStore;
    workspaceId: string;
    userId: string;
    pluginId: string;
    signal: AbortSignal;
}) {
    if (Object.keys(params).some(key => !REQUEST_KEYS.has(key)) ||
        (params.model !== undefined && params.model !== MODEL)) {
        throw failure('Unknown image option or model.', 'invalid-envelope');
    }
    const price = resolveImageBudget(context.config, OPENAI_IMAGE_ROUTE);
    if (!price) throw failure('The host has no approved image model and price bound.', 'policy-denied');
    const { prompt, references = [], size = PORTABLE_IMAGE_SIZES['16:9'][0], quality = 'medium' } = params;
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 7500 || !Array.isArray(references) || references.length > 3) {
        throw failure('Supply a prompt and up to three reference photos.', 'invalid-envelope');
    }
    if (typeof size !== 'string' || !SUPPORTED_SIZES.has(size) || typeof quality !== 'string' || !SUPPORTED_QUALITIES.has(quality)) {
        throw failure('Choose a supported image size and quality.', 'invalid-envelope');
    }
    const separator = size.indexOf('x');
    const width = Number(size.slice(0, separator));
    const height = Number(size.slice(separator + 1));
    const reservationUsd = price.maxImageUsd;
    const photos = references.map(referenceBytes);
    await context.authorize();
    context.signal.throwIfAborted();
    const apiKey = await context.resolveKey();
    if (!apiKey) throw failure('Connect OpenAI in OR3 or ask your workspace administrator to configure it.');
    const fields = { model: MODEL, prompt, size, quality, output_format: 'jpeg', output_compression: 82 };
    const headers = new Headers({ authorization: `Bearer ${apiKey}` });
    let body: FormData | string;
    if (photos.length) {
        const form = new FormData();
        for (const [key, value] of Object.entries(fields)) form.set(key, String(value));
        photos.forEach((photo, index) => form.append('image[]', new Blob([photo], { type: 'image/jpeg' }), `reference-${index + 1}.jpg`));
        body = form;
    } else {
        headers.set('content-type', 'application/json');
        body = JSON.stringify(fields);
    }
    const budget = {
        store: context.store, workspaceId: context.workspaceId, userId: context.userId, pluginId: context.pluginId,
        limitUsd: DEFAULT_CONTAINMENT_BUDGETS.maxAiSpendUsd,
    };
    context.signal.throwIfAborted();
    const reserved = await reservePersistentPluginAiSpend({ ...budget, amountUsd: reservationUsd });
    if (!reserved.ok) throw failure(reserved.message, reserved.code === 'budget-exceeded' ? reserved.code : 'unavailable');

    let actualSpendUsd = 0;
    let jpeg: string;
    try {
        context.signal.throwIfAborted();
        // A transport failure can follow a billable request. Keep the reserved amount until usage arrives.
        actualSpendUsd = reservationUsd;
        const response = await fetch(openAiApiUrl(context.baseUrl, photos.length ? 'images/edits' : 'images/generations'), {
            method: 'POST', headers, body, signal: context.signal, redirect: 'error',
        });
        if (!response.ok) {
            if ([400, 401, 403, 404, 422, 429].includes(response.status)) actualSpendUsd = 0;
            await response.body?.cancel().catch(() => {});
            throw providerError(response.status);
        }
        const result = await readBoundedBody(response, { maxBytes: MAX_RESPONSE_BYTES });
        if (!result.ok) throw failure('OpenAI returned an unreadable image response.');
        const payload = JSON.parse(result.text) as { data?: { b64_json?: unknown }[]; usage?: { input_tokens?: unknown; output_tokens?: unknown } } | null;
        const input = payload?.usage?.input_tokens;
        const output = payload?.usage?.output_tokens;
        if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 && typeof output === 'number' && Number.isSafeInteger(output) && output > 0) {
            const usd = (input * price.promptPerMillion + output * price.completionPerMillion) / 1_000_000;
            if (Number.isFinite(usd) && usd > 0) actualSpendUsd = usd;
        }
        const encoded = payload?.data?.[0]?.b64_json;
        const dimensions = typeof encoded === 'string' && /^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)
            ? jpegDimensions(Buffer.from(encoded, 'base64')) : undefined;
        if (typeof encoded !== 'string' || !dimensions || dimensions.width !== width || dimensions.height !== height) {
            throw failure('OpenAI returned an invalid image. The request may have been billed.');
        }
        jpeg = encoded;
    } catch (error) {
        if (context.signal.aborted || (error instanceof Error && 'rpcCode' in error)) throw error;
        throw failure('The host could not complete the OpenAI image request.');
    } finally {
        const settled = await settlePersistentPluginAiSpend({
            ...budget, reservationId: reserved.reservationId!, reservationWindowId: reserved.reservationWindowId!, actualSpendUsd,
        });
        if (!settled.ok) throw failure(settled.message, settled.code === 'budget-exceeded' ? settled.code : 'unavailable');
    }
    return { jpeg };
}
