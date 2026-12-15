// This fixed fragment runs inside the CSP-hashed sandbox program. Only the
// author's template supplies markup, class names and formatting instructions.
export const frameBindings = String.raw`
    const liveSelector = '[data-bind],[data-if],[data-class-if],[data-progress]';
    const templates = [];
    let singles = [];
    function prepareBindings() {
        for (const el of root.querySelectorAll(liveSelector + ',[data-repeat]')) {
            if (el.localName === 'style' || el.parentElement?.closest('[data-bind]')) throw Error();
        }
        for (const el of root.querySelectorAll('[data-repeat]')) {
            if (el.parentElement?.closest('[data-repeat]') || el.matches('button') || el.querySelector('button,style')) throw Error();
            const anchor = document.createComment('repeat');
            el.replaceWith(anchor);
            templates.push({ anchor, el, copies: [] });
        }
        singles = Array.from(root.querySelectorAll(liveSelector));
        renderValues({});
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
        if (d.bind !== undefined) el.textContent = formatValue(read(d.bind), d.format);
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
        for (const el of singles) applyValues(el, path => values[':' + path]?.[0]);
        let total = nodes;
        for (const {anchor, el, copies} of templates) {
            for (const copy of copies.splice(0)) copy.remove();
            const prefix = el.dataset.repeat + ':';
            const first = Object.keys(values).find(key => key.startsWith(prefix));
            const length = first ? Math.min(8, values[first].length) : 0;
            const walk = document.createTreeWalker(el, NodeFilter.SHOW_ALL);
            let size = 1;
            while (walk.nextNode()) size++;
            total += Math.max(0, length - 1) * size;
            if (total > 1000) throw Error();
            for (let i = 0; i < length; i++) {
                const copy = el.cloneNode(true);
                const read = path => values[prefix + path]?.[i];
                applyValues(copy, read);
                for (const child of copy.querySelectorAll(liveSelector)) applyValues(child, read);
                anchor.before(copy);
                copies.push(copy);
            }
        }
    }
`;
