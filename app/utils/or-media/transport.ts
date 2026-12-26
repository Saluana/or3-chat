import { useUserApiKey, getUserApiKeyGeneration } from '~/core/auth/useUserApiKey';
import { boundedBytes, buildRequest, MAX_RESULT_BYTES, mediaType, requestMedia, routerBase, MediaFailure } from '~~/shared/or-media/provider';
import type { MediaPlugin } from '~~/shared/or-media/types';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';

import { clearReceipt, readReceipt, type Receipt } from './recovery';
export function receiptKey(scope: WorkspaceOperationScope, message: string, call: string) {
    return 'or-media:' + JSON.stringify([scope.workspaceId, scope.subject, message, call]);
}

function delay(signal: AbortSignal, ms: number) {
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
        signal.addEventListener('abort', abort, { once: true });
    });
}

export async function generate(plugin: MediaPlugin, args: Record<string, unknown>, refs: Record<string, string>,
    scope: WorkspaceOperationScope, storageKey: string, resume: boolean | string = false,
    delivery?: { separateScene?: boolean }) {
    let sendOriginal = false;
    const { apiKey } = useUserApiKey();
    const generation = getUserApiKeyGeneration();
    const signal = scope.signal;
    const key = apiKey.value;
    const kind = plugin.kind;
    let receipt: Receipt | undefined;
    let recovery = typeof resume === 'string' ? resume : undefined;
    if (typeof resume === 'string') {
        if (!recovery || kind !== 'video' || import.meta.env.OR3_STATIC_BUILD) throw new Error('Invalid video recovery.');
    } else if (resume) {
        receipt = readReceipt(storageKey);
        if (!receipt || kind !== 'video') throw new Error('No unexpired video job in this tab.');
    }
    const request = async (): Promise<Partial<Receipt> & { ready?: boolean; needsOriginal?: boolean; bytes?: Uint8Array<ArrayBuffer> }> => {
        if (import.meta.env.OR3_STATIC_BUILD) {
            if (!key) throw new Error('Connect OpenRouter to generate media.');
            return requestMedia(key, routerBase, signal, receipt ? { poll: receipt.poll } : { kind, body: buildRequest(plugin, args, refs) });
        }
        const response = await fetch('/api/openrouter/media', {
            method: 'POST', signal, redirect: 'error',
            headers: { 'Content-Type': 'application/json', 'x-or3-cloud-intent': 'mutation',
                ...(key && { 'x-or3-openrouter-key': key }) },
            body: JSON.stringify({ workspaceId: scope.workspaceId, kind, tool: plugin.tool.name,
                args: receipt || recovery ? {} : args,
                refs: sendOriginal && args.appendTo ? { original: refs[String(args.appendTo)] } : receipt || recovery ? {} : refs,
                ...(resume && receipt?.appendHash && { sceneOnly: true }), receipt, recovery }),
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => null) as { mediaError?: string } | null;
            // A sealed handle may be valid for another credential. Only
            // provider errors carry mediaError. Never mark a shared card as
            // expired solely because the current connection cannot open it.
            if (recovery && response.status === 410 && !payload?.mediaError)
                throw new MediaFailure('Use the original OpenRouter connection to retrieve this video.', 403);
            const title: Record<number, string> = { 400: 'Invalid media request', 401: 'Connect OpenRouter',
                403: 'Workspace or model access denied', 413: 'References too large', 429: 'OR3 request limit reached' };
            throw new MediaFailure(payload?.mediaError || (title[response.status] ?? 'Media service unavailable') +
                ' (HTTP ' + response.status + ').', response.status, Number(response.headers.get('Retry-After')) || undefined);
        }
        if (response.headers.get('content-type')?.includes('application/json'))
            return JSON.parse(new TextDecoder().decode(await boundedBytes(response, 2048))) as Receipt;
        if (delivery && response.headers.get('X-OR3-Scene') === 'separate') delivery.separateScene = true;
        return { bytes: await boundedBytes(response, MAX_RESULT_BYTES) };
    };
    let failures = 0;
    let polls = 0;
    let immediate = false;
    for (;;) {
        scope.assertCurrent('write');
        if (generation !== getUserApiKeyGeneration()) throw new Error('OpenRouter connection changed.');
        let result;
        try { result = await request(); failures = 0; }
        catch (error) {
            // A receipt means this is a read. Never replay the initial paid POST.
            if (receipt && error instanceof MediaFailure && [410, 422].includes(error.status)) clearReceipt(storageKey);
            const wait = error instanceof MediaFailure ? error.retryAfter ?? 0 : 0;
            if ((!receipt && !recovery) || signal.aborted || failures >= 2 ||
                wait > 60 || !(error instanceof TypeError || (error instanceof MediaFailure &&
                    [408, 429, 500, 502, 503, 504].includes(error.status)))) throw error;
            await delay(signal, Math.max(wait * 1000, 5000 * ++failures));
            continue;
        }
        scope.assertCurrent('write');
        if (generation !== getUserApiKeyGeneration()) throw new Error('OpenRouter connection changed.');
        if (result.bytes) {
            const type = mediaType(kind, result.bytes);
            return new Blob([result.bytes], { type });
        }
        if (!result.poll || kind !== 'video') throw new Error('No media returned.');
        recovery = undefined;
        receipt = { ...(result.appendHash && { appendHash: result.appendHash }), poll: result.poll, proof: result.proof, expires: result.expires ?? receipt?.expires ?? Date.now() + 86_400_000,
            model: result.model ?? receipt?.model ?? (typeof args.model === 'string' ? args.model : undefined) };
        try { sessionStorage.setItem(storageKey, JSON.stringify(receipt)); } catch { /* Polling can continue without tab recovery. */ }
        if (result.needsOriginal) {
            if (!receipt.appendHash || !args.appendTo || sendOriginal) throw new Error('Could not recover the original clip.');
            sendOriginal = true;
            continue;
        }
        // A repeated ready response must not create an unbounded request loop.
        if (result.ready === true && !immediate) { immediate = true; continue; }
        await delay(signal, [1000, 1000, 1500, 1500][polls++] ?? 2000);
    }
}
