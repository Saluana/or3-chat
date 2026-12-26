import { frameMarkdown } from './frame-markdown';

// This fixed fragment runs inside the CSP-hashed sandbox program. Only the
// author's template supplies markup, class names and formatting instructions.
export const frameBindings = String.raw`
${frameMarkdown}
    let markdownBudget;
    const destinations = new WeakMap();
    const liveSelector = '[data-src],[data-href],[data-classes],[data-bind],[data-if],[data-class-if],[data-progress]';
    const templates = [];
    let singles = [];
    function prepareBindings(values) {
        for (const el of root.querySelectorAll(liveSelector + ',[data-repeat]')) {
            if (el.localName === 'style' || el.parentElement?.closest('[data-bind]')) throw Error();
        }
        for (const el of root.querySelectorAll('[data-repeat]')) {
            if (el.parentElement?.closest('[data-repeat]') || el.matches('button') || el.querySelector('button,style')) throw Error();
            const anchor = document.createComment('repeat');
            el.replaceWith(anchor);
            const walk = document.createTreeWalker(el, NodeFilter.SHOW_ALL);
            let size = 1;
            while (walk.nextNode()) size++;
            templates.push({ anchor, el, size, copies: [] });
        }
        singles = Array.from(root.querySelectorAll(liveSelector));
        renderValues(values ?? {});
    }
    function numeric(value) {
        if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return NaN;
        return Number(value);
    }
    function formatValue(value, format) {
        if (value == null) return '—';
        if (!format) return String(value);
        if (['date','time','datetime'].includes(format)) {
            const date = new Date(value);
            if (!Number.isFinite(date.getTime())) return '—';
            return format === 'date' ? date.toLocaleDateString() : format === 'time' ? date.toLocaleTimeString() : date.toLocaleString();
        }
        const n = numeric(value);
        if (!Number.isFinite(n)) return '—';
        if (/^currency:[A-Z]{3}$/.test(format))
            return n.toLocaleString(undefined, { style: 'currency', currency: format.slice(9) });
        return n.toLocaleString(undefined, { maximumFractionDigits: 6 }) + (format === 'percent' ? '%' : '');
    }
    function matchesValue(value, op, expected) {
        if (value == null) return false;
        if (!op) return Boolean(value);
        if (op === 'eq') return String(value) === expected;
        if (op === 'ne') return String(value) !== expected;
        const a = numeric(value), b = numeric(expected);
        if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
        return op === 'gt' ? a > b : op === 'lt' ? a < b : op === 'gte' ? a >= b : op === 'lte' && a <= b;
    }
    function applyValues(el, read) {
        const d = el.dataset;
        if (el.localName === 'img' && d.src) {
            const image = read(d.src, '@image');
            if (typeof image === 'string' && /^data:image\/(png|jpeg);base64,/.test(image)) el.src = image;
            else el.removeAttribute('src');
        }
        if (el.localName === 'a' && d.href) {
            const url = read(d.href);
            if (typeof url === 'string' && url.startsWith('https://')) {
                destinations.set(el, url);
                el.setAttribute('role', 'link');
                el.tabIndex = 0;
            } else {
                destinations.delete(el);
                el.removeAttribute('role');
                el.removeAttribute('tabindex');
            }
        }
        for (const rule of d.classes?.split(';').slice(0, 8) ?? []) {
            const parts = rule.trim().split(/\s+/);
            const name = parts.pop();
            if (/^[a-zA-Z_][\w-]{0,63}$/.test(name)) el.classList.toggle(name, matchesValue(read(parts[0]), parts[1], parts[2]));
        }
        if (d.bind !== undefined) {
            const value = read(d.bind);
            if (d.format === 'markdown' && typeof value === 'string' && markdownBudget > 0)
                markdownBudget -= renderMarkdown(el, value, markdownBudget);
            else el.textContent = formatValue(value, d.format === 'markdown' ? undefined : d.format);
        }
        if (d.progress !== undefined && el.localName === 'progress') {
            const n = numeric(read(d.progress));
            if (Number.isFinite(n)) el.value = Math.min(el.max, Math.max(0, n));
            else el.removeAttribute('value');
        }
        for (const rule of ['if','classIf']) {
            if (d[rule] === undefined) continue;
            const parts = d[rule].trim().split(/\s+/);
            const name = rule === 'classIf' ? parts.pop() : null;
            const match = matchesValue(read(parts[0]), parts[1], parts[2]);
            if (name) el.classList.toggle(name, match);
            else el.hidden = !match;
        }
    }
    function renderValues(values) {
        markdownBudget = 1000 - nodes;
        // Reserve a text node for each binding, including fallback text.
        markdownBudget -= singles.filter(el => el.hasAttribute('data-bind')).length;
        for (const template of templates) {
            const prefix = template.el.dataset.repeat + ':';
            const first = Object.keys(values).find(key => key.startsWith(prefix));
            template.length = first ? Math.min(8, values[first].length) : 0;
            markdownBudget -= template.length * (Number(template.el.hasAttribute('data-bind')) +
                template.el.querySelectorAll('[data-bind]').length);
            markdownBudget -= Math.max(0, template.length - 1) * template.size;
        }
        if (markdownBudget < 0) throw Error();
        for (const el of singles) applyValues(el, (path, prefix = '') => values[prefix + ':' + path]?.[0]);
        for (const {anchor, el, copies, length} of templates) {
            for (const copy of copies.splice(0)) copy.remove();
            const prefix = el.dataset.repeat + ':';
            for (let i = 0; i < length; i++) {
                const copy = el.cloneNode(true);
                const read = (path, kind = '') => values[kind + prefix + path]?.[i];
                applyValues(copy, read);
                for (const child of copy.querySelectorAll(liveSelector)) applyValues(child, read);
                anchor.before(copy);
                copies.push(copy);
            }
        }
    }
`;
