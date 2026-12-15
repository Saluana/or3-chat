// Fixed sandbox code. Input is always text. Only these literal element names
// can produce nodes, and no attributes, URLs or raw HTML are ever parsed.
export const frameMarkdown = String.raw`
    function renderMarkdown(el, text, budget) {
        const fragment = document.createDocumentFragment();
        let remaining = Math.min(budget, 256);
        function append(parent, child) {
            if (--remaining < 0) throw RangeError();
            parent.append(child);
            return child;
        }
        function tag(parent, name) {
            return append(parent, document.createElement(name));
        }
        function inline(parent, line) {
            const pattern = /\x60([^\x60]+)\x60|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|(?:^|(?<=\s))_([^_]+)_(?!\w)/g;
            let start = 0;
            for (const m of line.matchAll(pattern)) {
                if (m.index > start) append(parent, line.slice(start, m.index));
                const name = m[1] ? 'code' : m[2] || m[3] ? 'strong' : 'em';
                append(tag(parent, name), m[1] || m[2] || m[3] || m[4] || m[5]);
                start = m.index + m[0].length;
            }
            if (start < line.length) append(parent, line.slice(start));
        }
        const lines = text.replace(/\r\n?/g, '\n').split('\n');
        const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
        let block;
        try {
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i].trim();
                const heading = /^(#{1,6})\s+(.+)/.exec(line);
                const item = /^([-+*]|\d+\.)\s+(.+)/.exec(line);
                if (!line) block = null;
                else if (/^\x60{3}/.test(line)) {
                    const start = ++i;
                    while (i < lines.length && !/^\s*\x60{3}\s*$/.test(lines[i])) i++;
                    append(tag(tag(fragment, 'pre'), 'code'), lines.slice(start, i).join('\n'));
                    block = null;
                } else if (heading) {
                    inline(tag(fragment, 'h' + heading[1].length), heading[2]);
                    block = null;
                } else if (item) {
                    const name = item[1].endsWith('.') ? 'ol' : 'ul';
                    if (block?.localName !== name) block = tag(fragment, name);
                    inline(tag(block, 'li'), item[2]);
                } else if (line.includes('|') && lines[i+1]?.includes('|') &&
                    cells(lines[i+1]).every(cell => /^:?-{3,}:?$/.test(cell))) {
                    const table = tag(fragment, 'table');
                    const row = tag(tag(table, 'thead'), 'tr');
                    for (const cell of cells(line)) inline(tag(row, 'th'), cell);
                    const body = tag(table, 'tbody');
                    i++;
                    while (lines[i+1]?.includes('|')) {
                        const tr = tag(body, 'tr');
                        for (const cell of cells(lines[++i])) inline(tag(tr, 'td'), cell);
                    }
                    block = null;
                } else {
                    if (block?.localName !== 'p') block = tag(fragment, 'p');
                    else append(block, ' ');
                    inline(block, line);
                }
            }
        } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            el.textContent = text;
            return Math.min(budget, 256);
        }
        el.replaceChildren(fragment);
        return Math.min(budget, 256) - remaining;
    }
`;
