import type { WidgetTools } from '~~/shared/workspace-chat-home/tools';
import { projections, type WidgetSource } from '~~/shared/workspace-chat-home/source';
import { bindingPlan } from './widget-bindings';
import { z } from 'zod';
import { widgetAttributes, widgetTags } from '~~/shared/workspace-chat-home/frame';
import { widgetDesign, widgetKey } from '~~/shared/workspace-chat-home/generated';
import { validTimerMinutes } from './widget-duration';
import guide from './widget-guide.md?raw';

export const imageHint = 'Images ARE supported. Use <img data-src="photo" alt="Photo"> where photo is a JSON path. Set source.imageHost to the image hostname, which can differ from the API host. OR3 fetches the image for the sandbox. See get_widget_guide topic images.';

export const guideQuery = z.strictObject({
    topic: z.enum(['design', 'layout', 'images', 'theming', 'data', 'tools', 'memory', 'animation', 'examples', 'editing']).optional(),
});
export function widgetGuide(args: unknown) {
    const { topic } = guideQuery.parse(args);
    // Topic-specific reads must still explain brokered images, even when
    // a previous turn described the older, text-only renderer.
    const withCapabilities = (text: string) => text.replace(/^[^\n]+/, heading => heading + '\n' + imageHint);
    if (!topic) return withCapabilities(guide.trim());
    const section = guide.split(/^## /m).find(part => part.split(/\r?\n/, 1)[0] === topic);
    if (!section) throw new Error('Unknown guide topic.');
    return withCapabilities('## ' + section.trim());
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
            if (tag === 'img' && attr.name === 'src') issues.add(imageHint);
            else if (!attributes.has(attr.name)) issues.add('Unsupported attribute ' + attr.name + ' on ' + tag + '.');
        }
        const css = tag === 'style' ? node.textContent : node.getAttribute('style');
        if (css && /@import|url\s*\(/i.test(css)) issues.add('External CSS resources are unavailable.');
        if (tag === 'style') return;
        if (tag === 'img' && (!node.hasAttribute('data-src') || !node.hasAttribute('alt')))
            issues.add('Images require data-src and alt.');
        if (tag === 'a' && !node.hasAttribute('data-href')) issues.add('Links require data-href.');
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
    const plan = bindingPlan(template.content, design.source ?? design.connector ?? design.tools?.read);
    if (design.tools) {
        if (design.source || design.connector || design.action || template.content.querySelector('[data-weather],[data-href],[data-src]'))
            issues.add('Keep tool widgets separate from connectors, public sources, weather, links and chat prompts.');
        if (design.tools.read && !plan.bindings) issues.add('Bind at least one field from tools.read.');
        for (const { row } of design.tools.actions ?? []) {
            if (row && !plan.bindings?.some(b => b.repeat === row.repeat && b.path === row.label))
                issues.add('Display the row label in the matching data-repeat.');
        }
    }
    if (design.connector) {
        if (design.source || design.action || template.content.querySelector('[data-weather],[data-href],[data-src]'))
            issues.add('Use a connector by itself without external requests, links or chat actions.');
        if (!plan.bindings) issues.add('Use data-bind or data-repeat to display connector fields.');
    }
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

export function projectedConnector({ connector, html }: z.infer<typeof widgetDesign>) {
    if (!connector) return;
    const template = document.createElement('template');
    template.innerHTML = html;
    const { bindings } = bindingPlan(template.content, connector);
    return bindings && { ...connector, bindings };
}

export function projectedTools({ tools, html }: z.infer<typeof widgetDesign>): WidgetTools | undefined {
    if (!tools?.read) return tools?.actions ? { actions: tools.actions } : undefined;
    const template = document.createElement('template');
    template.innerHTML = html;
    const { bindings = [] } = bindingPlan(template.content, tools.read);
    for (const { row } of tools.actions ?? []) {
        if (row && !bindings.some(b => b.repeat === row.repeat && b.path === row.path))
            bindings.push({ repeat: row.repeat, path: row.path });
    }
    return { ...tools, read: { ...tools.read, bindings: projections.parse(bindings) } };
}
