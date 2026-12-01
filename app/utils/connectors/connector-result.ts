import { stripMarkdown } from '../../core/search/command-palette/snippets';
import { asConnectorRecord } from './mcp-client';

import { isDeviceConnectorToolName } from '~~/shared/chat/connector-tool-names';
import { containsConnectorKey } from './credential-echo';

export { CONNECTOR_TOOL_PREFIX } from '../../../shared/chat/connector-tool-names';

export function isConnectorToolName(name: string): boolean {
    return isDeviceConnectorToolName(name) || /^or3_connector_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(name);
}

/** Connector cards use the underlying action. The provider transcript keeps the original call. */
export interface ConnectorSource {
    title: string;
    url: string;
    excerpt: string;
}

/** An image a connector returned, saved in this chat's files and shown in its tool card. */
export interface ConnectorImage {
    hash: string;
    mime: string;
    title?: string;
}

export interface ConnectorResult {
    text: string;
    isError?: true;
    source?: ConnectorSource;
    images?: ConnectorImage[];
}

const connectorImageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_CONNECTOR_IMAGES = 4;
export const MAX_CONNECTOR_IMAGE_BYTES = 5 * 1024 * 1024;

function readImages(value: unknown): ConnectorImage[] {
    if (!Array.isArray(value)) return [];
    return value.slice(0, MAX_CONNECTOR_IMAGES).flatMap(item => {
        const image = asConnectorRecord(item);
        if (typeof image?.hash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(image.hash) ||
            typeof image.mime !== 'string' || !connectorImageTypes.has(image.mime)) return [];
        const title = typeof image.title === 'string' ? image.title.trim().slice(0, 120) : '';
        return [{ hash: image.hash, mime: image.mime, ...(title ? { title } : {}) }];
    });
}

export function decodeBase64(data: string): Uint8Array<ArrayBuffer> | null {
    if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return null;
    try {
        const binary = atob(data);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        return bytes;
    } catch { return null; }
}

export async function sha256Hash(bytes: Uint8Array<ArrayBuffer>) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return 'sha256:' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Inline images from an MCP reply, hashed the way this app's file store names them.
 * Invalid, unsupported, oversized and extra images are left out. */
export async function connectorImages(result: Record<string, unknown>): Promise<(ConnectorImage & { data: string })[]> {
    const images: (ConnectorImage & { data: string })[] = [];
    for (const item of Array.isArray(result.content) ? result.content : []) {
        const block = asConnectorRecord(item);
        if (images.length === MAX_CONNECTOR_IMAGES) break;
        if (block?.type !== 'image' || typeof block.data !== 'string' || typeof block.mimeType !== 'string') continue;
        const mime = block.mimeType.toLowerCase();
        if (!connectorImageTypes.has(mime) || block.data.length > 4 * Math.ceil(MAX_CONNECTOR_IMAGE_BYTES / 3)) continue;
        const bytes = decodeBase64(block.data);
        if (!bytes?.byteLength) continue;
        const title = typeof block.title === 'string' ? block.title.trim().slice(0, 120) : '';
        images.push({ hash: await sha256Hash(bytes), mime, data: block.data, ...(title ? { title } : {}) });
    }
    return images;
}

function readSource(value: unknown): ConnectorSource | undefined {
    const source = asConnectorRecord(value);
    if (typeof source?.title !== 'string' || !source.title.trim() ||
        typeof source.excerpt !== 'string' || !source.excerpt.trim() ||
        typeof source.url !== 'string' || source.url.length > 2048) return;
    try {
        const url = new URL(source.url);
        if (url.protocol !== 'https:' || url.username || url.password) return;
        if (url.href.length > 2048) return;
        return { title: source.title.trim().slice(0, 200), url: url.href, excerpt: source.excerpt.trim().slice(0, 2000) };
    } catch { return; }
}

/** Parse an already-saved result, including parsed JSON supplied by a tool card. */
export function readConnectorResult(value: unknown): ConnectorResult | null {
    if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch { return null; }
    }
    const record = asConnectorRecord(value);
    if (typeof record?.text !== 'string' || !record.text.trim()) return null;
    if (record.isError === true) return { text: record.text, isError: true };
    const source = readSource(record.source);
    const images = readImages(record.images);
    return { text: record.text, ...(source ? { source } : {}), ...(images.length ? { images } : {}) };
}

export function isStructuredConnectorText(text: string) {
    try {
        const value: unknown = JSON.parse(text);
        return Array.isArray(value) || !!asConnectorRecord(value);
    } catch { return /^\s*(?:\{\s*"|\[\s*[[{"\d-])/.test(text); }
}

function sourcePreview(excerpt: string) {
    const prose = stripMarkdown(excerpt.replace(/^#{1,6} +.+$/gm, '')).replace(/\s+/g, ' ').trim();
    if (prose.length <= 320) return prose;
    const end = prose.lastIndexOf(' ', 317);
    return prose.slice(0, end > 0 ? end : 317) + '…';
}

function microsoftLearnSources(blocks: string[]): ConnectorSource[] {
    const sources = new Map<string, ConnectorSource>();
    for (const block of blocks) {
        let value: unknown;
        try { value = JSON.parse(block); } catch { continue; }
        const records = asConnectorRecord(value)?.results ?? value;
        for (const item of Array.isArray(records) ? records : [records]) {
            const record = asConnectorRecord(item);
            if (!record) continue;
            const source = readSource({ title: record.title, url: record.contentUrl ?? record.url,
                excerpt: record.content ?? record.description ?? record.codeSnippet });
            if (source && new URL(source.url).hostname === 'learn.microsoft.com' && !sources.has(source.url))
                sources.set(source.url, source);
            if (sources.size === 5) return [...sources.values()];
        }
    }
    return [...sources.values()];
}

export function serializeConnectorResult(
    result: Record<string, unknown>, key?: string | readonly string[], microsoftLearnSearch = false,
    images: readonly ConnectorImage[] = [],
): string {
    const keys = typeof key === 'string' ? [key] : key ?? [];
    const assertNoKey = (value: unknown) => {
        if (keys.some(secret => containsConnectorKey(value, secret)))
            throw new Error('This connector returned private information and its reply was withheld.');
    };
    assertNoKey(result);
    const structured = asConnectorRecord(result.structuredContent);
    const content = (Array.isArray(result.content) ? result.content : []).map(asConnectorRecord);
    const blocks = content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []);
    const structuredText = typeof structured?.text === 'string' ? structured.text.trim() : '';
    if (result.isError === true) {
        const text = blocks.join('\n\n').trim() || structuredText || 'This connector could not complete the request. Try again.';
        const projected: ConnectorResult = { text: text.slice(0, 6000), isError: true };
        assertNoKey(projected);
        return JSON.stringify(projected);
    }

    const notes: string[] = [];
    let resourceSource: ConnectorSource | undefined;
    for (const block of content) {
        if (block?.type === 'image') {
            const title = typeof block.title === 'string' ? block.title.trim().slice(0, 120) : '';
            notes.push(title ? `[image: ${title}]` : '[image]');
        } else if (block?.type === 'resource_link') {
            const title = block.title ?? block.name;
            const source = readSource({ title, url: block.uri, excerpt: block.description || title });
            if (!source) continue;
            resourceSource ??= source;
            notes.push(`[source: ${source.title}] ${source.url}`);
        } else if (block?.type === 'resource') {
            const resource = asConnectorRecord(block.resource);
            const text = typeof resource?.text === 'string' ? resource.text.trim().slice(0, 1500) : '';
            if (text) notes.push(`[embedded resource] ${text}`);
        }
    }
    const sources = microsoftLearnSearch ? microsoftLearnSources(blocks) : [];
    const main = sources.length
        ? sources.map(({ title, url, excerpt }) => [title, url, excerpt.slice(0, 750)].join('\n')).join('\n\n')
        : structuredText || blocks.join('\n\n').trim();
    if (images.length) notes.push(images.length === 1 ? 'The image is shown to the user in the tool card.'
        : `${images.length} images are shown to the user in the tool card.`);
    const text = notes.length ? [main.slice(0, 3500), ...notes].filter(Boolean).join('\n\n') : main;
    if (!text.trim()) throw new Error('This connector returned no readable answer.');
    let source = readSource(structured?.source);
    if (!source && sources[0]) {
        const first = sources[0];
        source = { ...first, excerpt: sourcePreview(first.excerpt) || first.excerpt };
    }
    source ??= resourceSource;
    const shown = readImages(images);
    const projected: ConnectorResult = { text: text.trim().slice(0, 6000), ...(source ? { source } : {}),
        ...(shown.length ? { images: shown } : {}) };
    assertNoKey(projected);
    return JSON.stringify(projected);
}
