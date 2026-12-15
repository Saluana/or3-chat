import type { WidgetSource } from '~~/shared/workspace-chat-home/source';
import { bindingPlan } from './widget-bindings';
import { z } from 'zod';
import { widgetAttributes, widgetTags } from '~~/shared/workspace-chat-home/frame';
import { widgetDesign, widgetKey } from '~~/shared/workspace-chat-home/generated';
import { validTimerMinutes } from './widget-duration';
import guide from './widget-guide.md?raw';

export const guideQuery = z.strictObject({
    topic: z.enum(['design', 'layout', 'theming', 'data', 'memory', 'animation', 'examples', 'editing']).optional(),
});
export function widgetGuide(args: unknown) {
    const { topic } = guideQuery.parse(args);
    if (!topic) return guide.trim();
    const section = guide.split(/^## /m).find(part => part.split(/\r?\n/, 1)[0] === topic);
    if (!section) throw new Error('Unknown guide topic.');
    return '## ' + section.trim();
}

const tags = new Set(widgetTags.split(' '));
const attributes = new Set(widgetAttributes.split(' '));

// This is author feedback. The isolated renderer still enforces its own policy.
export function widgetIssues(design: z.infer<typeof widgetDesign>) {
    const issues = new Set<string>();
    const fields = new Map(design.fields.map(field => [field.key, field]));
    const controls = new Set<string>();
    const template = document.createElement('template');
    template.innerHTML = design.html;
    let count = 0;
    const fragment = { hasContent: false };
    function visit(node: Node, depth: number) {
        if (++count > 1000 || depth > 32) {
            issues.add('Limit the fragment to 1000 nodes and 32 nesting levels.');
            return;
        }
        if (!(node instanceof Element)) {
            if (node.nodeType === 3 && node.textContent?.trim()) fragment.hasContent = true;
            return;
        }
        const tag = node.localName;
        if (!tags.has(tag) || node.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
            issues.add('Unsupported element <' + tag + '>. See get_widget_guide layout.');
            return;
        }
        for (const attr of node.attributes) {
            if (!attributes.has(attr.name)) issues.add('Unsupported attribute ' + attr.name + ' on ' + tag + '.');
        }
        const css = tag === 'style' ? node.textContent : node.getAttribute('style');
        if (css && /@import|url\s*\(/i.test(css)) issues.add('External CSS resources are unavailable.');
        if (tag === 'style') return;
        fragment.hasContent = true;
        const data = (node as HTMLElement).dataset;
        for (const key of ['field', 'countdown', 'minutes'] as const) {
            const name = data[key];
            if (name === undefined) continue;
            const field = fields.get(name);
            if (!field) issues.add('Missing field for data-' + key + ': ' + name);
            else if (key === 'countdown' && field.type !== 'date') issues.add('Countdown requires a date field.');
            else if (key === 'minutes' && (field.type !== 'number' || !validTimerMinutes(field.value)))
                issues.add('Timer requires a number field between 1 and 1440 minutes.');
        }
        if (data.weather !== undefined && (tag !== 'div' || !['', 'static', 'animated'].includes(data.weather)))
            issues.add('Use a div with data-weather or data-weather="animated".');
        if (tag === 'button' || data.timer !== undefined || data.check !== undefined) {
            const id = data.check ?? data.timer;
            if (tag !== 'button' || !id || !widgetKey.safeParse(id).success || controls.has(id) ||
                (data.check !== undefined && data.timer !== undefined))
                issues.add('Use a button with one unique, valid data-check or data-timer key.');
            else controls.add(id);
        }
        if ((data.timer === undefined) !== (data.minutes === undefined)) issues.add('Pair data-timer with data-minutes.');
        if (data.daily !== undefined && !data.check) issues.add('Use data-daily with data-check.');
        for (const child of node.childNodes) visit(child, depth + 1);
    }
    for (const node of template.content.childNodes) visit(node, 0);
    const plan = bindingPlan(template.content, design.source);
    for (const issue of plan.issues) issues.add(issue);
    if (count + plan.extra > 1000) issues.add('Keep the expanded widget within 1000 nodes.');
    if (controls.size > 50) issues.add('Use at most 50 distinct check and timer keys combined.');
    if (!fragment.hasContent) issues.add('Supply visible widget content.');
    for (const match of design.action?.prompt.matchAll(/\{\{([^{}]*)\}\}/g) ?? []) {
        if (!fields.has(match[1]!)) issues.add('Unknown prompt field ' + match[1]);
    }
    return [...issues].slice(0, 10).map(issue => issue.slice(0, 240));
}

export function projectedSource({ source, html }: z.infer<typeof widgetDesign>): WidgetSource | undefined {
    if (!source) return;
    const template = document.createElement('template');
    template.innerHTML = html;
    const { bindings } = bindingPlan(template.content, source);
    return bindings ? { ...source, bindings } : source;
}
