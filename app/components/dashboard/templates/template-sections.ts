import { isTemplateHighlightIncluded, maxSections, sectionMeta, type TemplatePage, type TextFormatting, type PageSection, type SectionType } from '~~/shared/workspace-templates/schema';

export function withIncludedTemplateHighlights(page: TemplatePage, included: ReadonlySet<string>): TemplatePage {
    let secondary = page.secondary;
    const sections = page.sections.map(section => {
        if (section.type !== 'features') return section;
        const items = section.items.filter(item => isTemplateHighlightIncluded(item.key, included));
        if (items.length === section.items.length) return section;
        if (!items.length && secondary?.target === section.id) secondary = undefined;
        return { ...section, items };
    });
    return sections.some((section, i) => section !== page.sections[i]) ? { ...page, sections, secondary } : page;
}

// Both the editor and the visitor page split the same plain text at the saved formatting ranges.
export function paragraphRuns(text: string, formatting?: TextFormatting) {
    const runs: Array<{ text: string; bold?: boolean; italic?: boolean; href?: string }> = [];
    let end = 0;
    for (const mark of formatting ?? []) {
        if (mark.from > end) runs.push({ text: text.slice(end, mark.from) });
        runs.push({ ...mark, text: text.slice(mark.from, mark.to) });
        end = mark.to;
    }
    if (end < text.length) runs.push({ text: text.slice(end) });
    return runs;
}

// Shared by the form editor and the visual editor so both build the same sections.
export function newSection(type: SectionType): PageSection {
    const id = crypto.randomUUID();
    switch (type) {
        case 'features':
            return { id, type, heading: 'What’s included', items: [] };
        case 'gallery':
            return { id, type, layout: 'grid', heading: 'See it in action', items: [] };
        case 'steps':
            return {
                id,
                type,
                heading: 'How it works',
                items: [
                    { title: 'Sign in or sign up', description: 'Use your existing account or create one to continue.' },
                    { title: 'Get your own copy', description: 'The workspace comes with the setup shown here.' },
                    { title: 'Start chatting', description: 'Use it as it is, or make it your own.' },
                ],
            };
        case 'quotes':
            return { id, type, heading: 'What people say', items: [{ quote: '', name: '', role: '' }] };
        case 'media':
            return { id, type, heading: '', body: '', image: '', alt: '' };
        case 'chat':
            return { id, type, heading: 'Example chat', question: '', answer: '' };
        case 'text':
            return { id, type, heading: '', body: '' };
        case 'faq':
            return { id, type, heading: 'Questions', items: [{ question: '', answer: '' }] };
        case 'cta':
            return { id, type, heading: 'Ready to get started?', body: '' };
    }
}

export function aboutSection(siteName: string): PageSection {
    return {
        id: crypto.randomUUID(),
        type: 'text',
        heading: `What is ${siteName}?`,
        body: `${siteName} is an AI chat workspace. Chat with leading AI models, keep your documents and files together, and add tools and plugins when you need them.`,
    };
}

export function sectionMenu(siteName: string, add: (section: PageSection) => void) {
    return [
        (Object.keys(sectionMeta) as SectionType[]).map((type) => ({
            label: sectionMeta[type].label,
            description: sectionMeta[type].description,
            icon: sectionMeta[type].icon,
            onSelect: () => add(newSection(type)),
        })),
        [
            {
                label: `About ${siteName}`,
                description: 'Explain the app to new visitors',
                icon: 'i-lucide-info',
                onSelect: () => add(aboutSection(siteName)),
            },
        ],
    ];
}

export function move(items: unknown[], i: number, by: -1 | 1) {
    const [item] = items.splice(i, 1);
    items.splice(i + by, 0, item);
}

export function removeSection(page: TemplatePage, i: number, toast: ReturnType<typeof useToast>) {
    const sections = page.sections;
    const [removed] = sections.splice(i, 1);
    if (!removed) return;
    const link = page.secondary?.target === removed.id ? page.secondary : undefined;
    if (link) page.secondary = undefined;
    toast.add({
        title: `${sectionMeta[removed.type].label} section removed`,
        actions: [
            {
                label: 'Undo',
                color: 'neutral',
                variant: 'outline',
                onClick: () => {
                    if (sections.length >= maxSections || sections.some(s => s.id === removed.id)) return;
                    if (link && !page.secondary) page.secondary = link;
                    sections.splice(Math.min(i, sections.length), 0, removed);
                },
            },
        ],
    });
}
