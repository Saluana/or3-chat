import { asConnectorRecord } from './mcp-client';

import { containsConnectorKey } from './credential-echo';

export { CONNECTOR_TOOL_PREFIX } from '../../../shared/chat/connector-tool-names';

export function isConnectorToolName(name: string): boolean {
    return /^or3_connector_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(name);
}

export interface ConnectorSource {
    title: string;
    url: string;
    excerpt: string;
}

export interface ConnectorResult {
    text: string;
    source?: ConnectorSource;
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
    const source = readSource(record.source);
    return source ? { text: record.text, source } : { text: record.text };
}

export function serializeConnectorResult(result: Record<string, unknown>, key?: string): string {
    if (result.isError === true) throw new Error('This connector could not complete the request. Try again.');
    const assertNoKey = (value: unknown) => {
        if (containsConnectorKey(value, key))
            throw new Error('This connector returned private information and its reply was withheld.');
    };
    assertNoKey(result);
    const structured = asConnectorRecord(result.structuredContent);
    const content = Array.isArray(result.content) ? result.content : [];
    const text = typeof structured?.text === 'string' && structured.text.trim() ? structured.text :
        content.map(item => {
            const block = asConnectorRecord(item);
            return block?.type === 'text' && typeof block.text === 'string' ? block.text : '';
        }).filter(Boolean).join('\n\n');
    if (!text.trim()) throw new Error('This connector returned no readable answer.');
    const source = readSource(structured?.source);
    const projected: ConnectorResult = { text: text.trim().slice(0, 6000), ...(source ? { source } : {}) };
    assertNoKey(projected);
    return JSON.stringify(projected);
}
