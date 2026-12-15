import { projections, type WidgetSource } from '~~/shared/workspace-chat-home/source';

const live = '[data-bind],[data-progress],[data-if],[data-class-if],[data-src],[data-href],[data-classes]';
const condition = /^(\S+)(?: (?:eq|ne|gt|lt|gte|lte) [^\s]{1,64})?$/;
const dynamic = '[data-field],[data-countdown],[data-date],[data-clock],[data-timer],[data-weather]';

export function bindingPlan(root: DocumentFragment, source?: Pick<WidgetSource, 'limit' | 'imageHost' | 'alert'>) {
    const issues = new Set<string>();
    const paths = new Map<string, { path: string; repeat?: string; image?: true; link?: true }>();
    let extra = 0;
    for (const el of root.querySelectorAll<HTMLElement>(live + ',[data-repeat],[data-format]')) {
        const d = el.dataset;
        const group = el.closest<HTMLElement>('[data-repeat]');
        const repeat = group?.dataset.repeat;
        if (!source) issues.add('Live bindings require a source.');
        if (el.matches('style,br,hr,' + dynamic) || el.parentElement?.closest(dynamic + ',[data-bind]'))
            issues.add('Keep live bindings separate from styles, fields and clock or timer output.');
        if (d.repeat !== undefined) {
            if (el.parentElement?.closest('[data-repeat]') || el.matches('button') ||
                el.querySelector('button,style,[data-weather]') || (!el.matches(live) && !el.querySelector(live)))
                issues.add('Repeat a template containing bindings, without nested repeats, styles, weather or controls.');
            const walk = document.createTreeWalker(el, NodeFilter.SHOW_ALL);
            let size = 1;
            while (walk.nextNode()) size++;
            extra += size * ((source?.limit ?? 4) - 1);
        }
        // Reserve room for plain text even when rich formatting falls back.
        if (d.bind !== undefined) extra += group ? (source?.limit ?? 4) : 1;
        if (d.bind !== undefined && (el.childElementCount || el.matches('progress')))
            issues.add('Use data-bind on a text-only element.');
        if (d.format !== undefined && (d.bind === undefined ||
            !/^(?:markdown|number|percent|date|time|datetime|currency:[A-Z]{3})$/.test(d.format)))
            issues.add('Pair data-bind with markdown, number, percent, date, time, datetime or currency:USD.');
        if (d.progress !== undefined && (!el.matches('progress') || !(Number(el.getAttribute('max')) > 0)))
            issues.add('Use data-progress on progress with a positive max.');
        function add(path: string, kind?: 'image' | 'link') {
            const key = JSON.stringify([repeat, path]);
            paths.set(key, { ...paths.get(key), path, ...(repeat !== undefined && { repeat }), ...(kind && { [kind]: true }) });
        }
        if (d.src !== undefined) {
            if (!el.matches('img') || !source?.imageHost) issues.add('Use img data-src with source.imageHost.');
            add(d.src, 'image');
        }
        if (d.href !== undefined) {
            if (!el.matches('a')) issues.add('Use a data-href for a clickable destination.');
            add(d.href, 'link');
        }
        if (d.classes !== undefined) {
            const rules = d.classes.split(';');
            if (rules.length > 8) issues.add('Use at most eight data-classes rules.');
            for (const rule of rules) {
                const parts = rule.trim().split(/\s+/);
                const name = parts.pop() ?? '';
                const match = condition.exec(parts.join(' '));
                if (!match || !/^[a-zA-Z_][\w-]{0,63}$/.test(name)) issues.add('Use data-classes="price gt 10 high;price lt 5 low".');
                else add(match[1]!);
            }
        }
        if (d.bind !== undefined) add(d.bind);
        if (d.progress !== undefined) add(d.progress);
        for (const rule of ['if', 'classIf'] as const) {
            const value = d[rule];
            if (value === undefined) continue;
            const parts = value.trim().split(/\s+/);
            if (rule === 'classIf' && !/^[a-zA-Z_][\w-]{0,63}$/.test(parts.pop() ?? ''))
                issues.add('End data-class-if with one CSS class name.');
            const match = condition.exec(parts.join(' '));
            if (!match) issues.add('Use a path or a comparison such as change gt 0.');
            else add(match[1]!);
        }
    }
    if (source?.alert && !paths.has(JSON.stringify([undefined, source.alert.path])))
        issues.add('Bind the alert path outside a repeat.');
    if (source?.imageHost && ![...paths.values()].some(p => p.image)) issues.add('Use an image binding with imageHost.');
    const parsed = paths.size ? projections.safeParse([...paths.values()]) : undefined;
    if (parsed && !parsed.success) issues.add('Use up to 32 short dot paths or $ for the root. Avoid reserved keys.');
    return { issues, bindings: parsed?.data, extra };
}
