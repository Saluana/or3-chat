import { asConnectorRecord } from '~/utils/connectors/mcp-client';
import { MAX_CONNECTOR_IMAGE_BYTES } from '~/utils/connectors/connector-result';
import { connectorFetch, connectorUrl } from './destination';

/**
 * Many services return previews as links, such as a design's page thumbnails, instead of inline images.
 * Fetch a few so the tool card can show them like inline ones. Previews are optional: any failure skips one.
 */
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const previewKey = /thumbnail|preview/i;
const maxPreviews = 4;

function previewLinks(value: unknown, found: Set<string>, key = '', depth = 0) {
    if (found.size >= maxPreviews || depth > 12) return;
    if (typeof value === 'string') {
        // The destination check below requires HTTPS on public hosts.
        if (previewKey.test(key) && /^https?:\/\//i.test(value) && value.length <= 2048) found.add(value);
        else if (value.length <= 200_000 && /^\s*[[{]/.test(value)) {
            // Many services put their JSON reply in a text block.
            try { previewLinks(JSON.parse(value), found, '', depth + 1); } catch { /* Plain text. */ }
        }
        return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [name, item] of Object.entries(value)) {
        // A preview's link usually sits in its `url`, or in a list of previews.
        const inPreview = previewKey.test(key) && (name === 'url' || name === 'href' || /^\d+$/.test(name));
        previewLinks(item, found, inPreview ? key : name, depth + 1);
    }
}

async function readImage(link: string, signal: AbortSignal) {
    try {
        const url = connectorUrl(link, undefined, true);
        // Signed previews need their query parameters on the actual request, too.
        const response = await connectorFetch(url,
            { headers: { accept: [...imageTypes].join(', ') }, signal }, { origin: url.origin, legacyMessages: true });
        const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
        const declared = Number(response.headers.get('content-length') ?? 0);
        if (!response.ok || !imageTypes.has(mimeType) || declared > MAX_CONNECTOR_IMAGE_BYTES || !response.body) {
            await response.body?.cancel().catch(() => undefined);
            return;
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            size += chunk.byteLength;
            if (size > MAX_CONNECTOR_IMAGE_BYTES) {
                await response.body.cancel().catch(() => undefined);
                return;
            }
            chunks.push(chunk);
        }
        return { type: 'image', mimeType, data: Buffer.concat(chunks).toString('base64') };
    } catch { return; }
}

/** MCP image blocks for the preview links in a reply that has no inline images. */
export async function linkedPreviewImages(reply: Record<string, unknown>, signal: AbortSignal) {
    const content = Array.isArray(reply.content) ? reply.content : [];
    if (reply.isError === true || content.some(item => asConnectorRecord(item)?.type === 'image')) return [];
    const links = new Set<string>();
    previewLinks([reply.structuredContent, content], links);
    if (!links.size) return [];
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
    const images = await Promise.all([...links].map(link => readImage(link, deadline)));
    return images.filter(image => image !== undefined);
}
