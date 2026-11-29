import { stripMarkdown } from '../../core/search/command-palette/snippets';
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

export function serializeConnectorResult(result: Record<string, unknown>, key?: string, microsoftLearnSearch = false): string {
    if (result.isError === true) throw new Error('This connector could not complete the request. Try again.');
    const assertNoKey = (value: unknown) => {
        if (containsConnectorKey(value, key))
            throw new Error('This connector returned private information and its reply was withheld.');
    };
    assertNoKey(result);
    const structured = asConnectorRecord(result.structuredContent);
    const content = Array.isArray(result.content) ? result.content : [];
    const blocks = content.map(item => {
        const block = asConnectorRecord(item);
        return block?.type === 'text' && typeof block.text === 'string' ? block.text : '';
    }).filter(Boolean);
    const sources = microsoftLearnSearch ? microsoftLearnSources(blocks) : [];
    const text = sources.length
        ? sources.map(({ title, url, excerpt }) => [title, url, excerpt.slice(0, 750)].join('\n')).join('\n\n')
        : typeof structured?.text === 'string' && structured.text.trim() ? structured.text : blocks.join('\n\n');
    if (!text.trim()) throw new Error('This connector returned no readable answer.');
    let source = readSource(structured?.source);
    if (!source && sources[0]) {
        const first = sources[0];
        source = { ...first, excerpt: sourcePreview(first.excerpt) || first.excerpt };
    }
    const projected: ConnectorResult = { text: text.trim().slice(0, 6000), ...(source ? { source } : {}) };
    assertNoKey(projected);
    return JSON.stringify(projected);
}
