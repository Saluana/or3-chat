import { SaxesParser } from 'saxes';
import { fetch } from 'undici';
import { publicWidgetUrl, widgetSource, type WidgetPayload, type BindingValues, type WidgetRow, type WidgetSource } from '../../shared/workspace-chat-home/source';
import { createSsrfSafeAgent } from '../utils/webhooks/ssrf-safe-agent';
import { readBoundedBody } from '../utils/plugins/connections/bounded-body';

const dispatcher = createSsrfSafeAgent();

function scalar(value: unknown) {
    return ['string', 'number', 'boolean'].includes(typeof value)
        ? String(value).trim().slice(0, 240) : '';
}

function select(value: unknown, path?: string) {
    if (path) for (const segment of path.split('.')) {
        if (!value || typeof value !== 'object' || !Object.hasOwn(value, segment)) return;
        value = (value as Record<string, unknown>)[segment];
    }
    return value;
}

export function widgetRows(source: WidgetSource, text: string) {
    const rows: WidgetRow[] = [];
    const limit = source.limit ?? 4;
    function add(value: unknown, extra: unknown, href: unknown) {
        const title = scalar(value);
        if (!title || rows.length >= limit) return;
        const detail = scalar(extra);
        const link = typeof href === 'string' && publicWidgetUrl(href.split('#', 1)[0]!.trim());
        rows.push({ title, ...(detail && { detail }), ...(link && { link }) });
    }
    if (source.format === 'json') {
        const data = select(JSON.parse(text), source.itemsPath);
        for (const item of Array.isArray(data) ? data : [data]) {
            add(select(item, source.titlePath ?? (typeof item === 'object' ? 'title' : undefined)),
                source.detailPath && select(item, source.detailPath),
                source.linkPath && select(item, source.linkPath));
            if (rows.length === limit) break;
        }
    } else {
        const parser = new SaxesParser();
        const stack: string[] = [];
        let itemDepth = 0;
        let title = '', link = '';
        parser.on('doctype', () => { throw Error('Unsupported feed'); });
        parser.on('opentag', tag => {
            stack.push(tag.name.toLowerCase());
            if (stack.length > 48) throw Error('Feed too deep');
            if (!itemDepth && ['item', 'entry'].includes(stack.at(-1)!)) {
                itemDepth = stack.length;
                title = link = '';
            } else if (itemDepth && stack.length === itemDepth + 1 && tag.name === 'link' &&
                (!tag.attributes.rel || tag.attributes.rel === 'alternate') && tag.attributes.href) {
                link = tag.attributes.href;
            }
        });
        function append(value: string) {
            if (!itemDepth) return;
            if (stack[itemDepth] === 'title' && title.length < 240) title += value;
            if (stack[itemDepth] === 'link' && link.length < 1024) link += value;
        }
        parser.on('text', append);
        parser.on('cdata', append);
        parser.on('closetag', () => {
            if (stack.length === itemDepth) {
                add(title, undefined, link);
                itemDepth = 0;
            }
            stack.pop();
        });
        parser.write(text).close();
    }
    return rows;
}

export function widgetPayload(source: WidgetSource, text: string): WidgetPayload {
    if (!source.bindings) return { rows: widgetRows(source, text) };
    const root = source.format === 'feed' ? widgetRows(source, text) : select(JSON.parse(text), source.itemsPath);
    const values: BindingValues = {};
    const lookup = (item: unknown, path: string) => path === '$' ? item : select(item, path);
    for (const { repeat, path, image, link } of source.bindings) {
        const list = repeat ? lookup(root, repeat) : [root];
        const items = Array.isArray(list) ? list.slice(0, source.limit ?? 4) : [];
        values[(repeat ?? '') + ':' + path] = items.map(item => {
            const value = lookup(item, path);
            if (image || link) return typeof value === 'string' ? publicWidgetUrl(value) ?? null : null;
            if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
            return typeof value === 'string' ? scalar(value) || null : null;
        });
    }
    if (Buffer.byteLength(JSON.stringify(values)) > 65536) throw Error('Too much widget data');
    return { rows: [], values };
}

export class WidgetReadFailure extends Error {
    constructor(readonly reason: 'busy' | 'format' | 'size' | 'timeout' | 'private') {
        super('Unreadable source');
    }
}

export async function fetchWidgetRows(input: WidgetSource) {
    const source = widgetSource.parse(input);
    const signal = AbortSignal.timeout(8000);
    const response = await fetch(source.url, {
        dispatcher, redirect: 'error', credentials: 'omit', signal,
        headers: { accept: source.format === 'json' ? 'application/json' : 'application/rss+xml, application/atom+xml, application/xml, text/xml' },
    }).catch(error => {
        if (signal.aborted) throw new WidgetReadFailure('timeout');
        throw error;
    });
    if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) throw new WidgetReadFailure('busy');
        if (response.status === 401 || response.status === 403) throw new WidgetReadFailure('private');
        throw Error('Source unavailable');
    }
    const body = await readBoundedBody(response as unknown as Response, { maxBytes: 524288 });
    if (signal.aborted) throw new WidgetReadFailure('timeout');
    if (!body.ok) {
        if (body.code === 'response-too-large') throw new WidgetReadFailure('size');
        throw Error('Unreadable source');
    }
    let payload: WidgetPayload;
    try { payload = widgetPayload(source, body.text); }
    catch { throw new WidgetReadFailure('format'); }
    if (source.imageHost && payload.values) await attachImages(source, payload.values);
    return payload;
}

// Only the broker may turn an API field into an image. The frame receives
// bounded raster bytes, never a network URL to assign to an image element.
export function rasterType(data: Buffer) {
    const fits = (w: number, h: number) => w > 0 && h > 0 && w <= 2048 && h <= 2048 && w * h <= 2_000_000;
    if (data.length >= 33 && data.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452'
        && fits(data.readUInt32BE(16), data.readUInt32BE(20)) && !data.includes('acTL')) return 'png';
    if (data.length < 12 || data.readUInt16BE(0) !== 0xffd8) return;
    for (let i = 2; i + 9 < data.length && data[i] === 255;) {
        const tag = data[i + 1];
        if (tag === 0xc0 || tag === 0xc2)
            return fits(data.readUInt16BE(i + 7), data.readUInt16BE(i + 5)) ? 'jpeg' : undefined;
        if (tag === 0xda || tag === 0xd9) return;
        const size = data.readUInt16BE(i + 2);
        if (size < 2) return;
        i += size + 2;
    }
}

async function readImage(url: string) {
    const response = await fetch(url, { dispatcher, redirect: 'error', credentials: 'omit',
        signal: AbortSignal.timeout(5000), headers: { accept: 'image/png,image/jpeg' } });
    const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!response.ok || !response.body || (mime !== 'image/jpeg' && mime !== 'image/png')) {
        await response.body?.cancel();
        return null;
    }
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 262144 || chunks.length >= 4096) return null;
        chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    if (data.length < 10 || 'image/' + rasterType(data) !== mime) return null;
    return 'data:' + mime + ';base64,' + data.toString('base64');
}

async function attachImages(source: WidgetSource, values: BindingValues) {
    let remaining = 4;
    const reads = new Map<string, Promise<string | null>>();
    await Promise.all((source.bindings ?? []).filter(b => b.image).map(async b => {
        const key = (b.repeat ?? '') + ':' + b.path;
        values['@image' + key] = await Promise.all((values[key] ?? []).map(value => {
            if (typeof value !== 'string' || new URL(value).hostname !== source.imageHost) return null;
            if (remaining-- <= 0) return null;
            if (!reads.has(value)) reads.set(value, readImage(value).catch(() => null));
            return reads.get(value) ?? null;
        }));
    }));
}
