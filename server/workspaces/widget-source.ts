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
    for (const { repeat, path } of source.bindings) {
        const list = repeat ? lookup(root, repeat) : [root];
        const items = Array.isArray(list) ? list.slice(0, source.limit ?? 4) : [];
        values[(repeat ?? '') + ':' + path] = items.map(item => {
            const value = lookup(item, path);
            if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
            return typeof value === 'string' ? scalar(value) || null : null;
        });
    }
    if (Buffer.byteLength(JSON.stringify(values)) > 65536) throw Error('Too much widget data');
    return { rows: [], values };
}

export async function fetchWidgetRows(input: WidgetSource) {
    const source = widgetSource.parse(input);
    const response = await fetch(source.url, {
        dispatcher, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8000),
        headers: { accept: source.format === 'json' ? 'application/json' : 'application/rss+xml, application/atom+xml, application/xml, text/xml' },
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw Error('Source unavailable');
    }
    const body = await readBoundedBody(response as unknown as Response, { maxBytes: 524288 });
    if (!body.ok) throw Error('Unreadable source');
    return widgetPayload(source, body.text);
}
