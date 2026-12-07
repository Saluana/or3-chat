import { WorkspaceModelChoicesSchema } from '../ai/workspace-models';
import { z } from 'zod';
import { COLOR_TOKEN_REGISTRY } from '../../app/theme/_shared/design-token-registry';

export const maxTemplateSlugLength = 80;
export const templateSlug = z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(maxTemplateSlugLength);
const text = (max: number) => z.string().trim().min(1).max(max);
const palette = z
    .record(z.string(), z.string().regex(/^#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/i))
    .refine((colors) => Object.keys(colors).every((key) => Object.hasOwn(COLOR_TOKEN_REGISTRY, key)));
export const appearanceSchema = z.object({
    base: text(100).regex(/^[a-z0-9][a-z0-9-]*$/),
    light: palette,
    dark: palette,
});
export const categories = ['appearance', 'plugins', 'tools', 'connectors', 'prompts'] as const;
export type Category = (typeof categories)[number];
type HighlightCategory = Category | 'custom';
export function highlightCategory(key: string): HighlightCategory {
    return key.split('/')[0] as HighlightCategory;
}
export function isTemplateHighlightIncluded(key: string, included: ReadonlySet<string>) {
    return /^custom\/[\w-]+$/.test(key) || included.has(key);
}
export const labels: Record<HighlightCategory, string> = {
    custom: 'Custom text',
    appearance: 'Workspace theme',
    plugins: 'Plugins',
    tools: 'Tools',
    connectors: 'Connectors',
    prompts: 'System prompts',
};
/** One plain line per setup row, for people who don't know the terms. */
export const categoryDescriptions: Record<Exclude<Category, 'tools'>, string> = {
    appearance: 'The colours and style of the workspace people get.',
    plugins: 'Extra features, and the actions the AI can take.',
    connectors: 'Links to outside apps and data. Each person connects their own account.',
    prompts: 'Saved instructions that shape how the AI responds.',
};
export const categoryIcons: Record<HighlightCategory, string> = {
    custom: 'i-lucide-star',
    appearance: 'i-lucide-palette',
    plugins: 'i-lucide-blocks',
    tools: 'i-lucide-wrench',
    connectors: 'i-lucide-plug',
    prompts: 'i-lucide-message-square',
};
export const templateIcons = [
    'i-lucide-palette', 'i-lucide-sliders-horizontal', 'i-lucide-image', 'i-lucide-leaf',
    'i-lucide-tree-pine', 'i-lucide-flower-2', 'i-lucide-chef-hat', 'i-lucide-utensils',
    'i-lucide-calendar', 'i-lucide-calculator', 'i-lucide-map-pin', 'i-lucide-clipboard-list',
    'i-lucide-wrench', 'i-lucide-blocks', 'i-lucide-plug', 'i-lucide-message-square',
    'i-lucide-book-open', 'i-lucide-briefcase', 'i-lucide-camera', 'i-lucide-star',
] as const;
export const maxTemplateIconLength = 32_000;
const webp = (max: number) => z.string().max(max).regex(/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/);
const icon = z.union([z.enum(templateIcons), webp(maxTemplateIconLength)]).optional();
export interface Choice {
    id: string;
    label: string;
    description: string;
}
export const pageLayout = z.enum(['classic', 'spotlight', 'compact']);
export const maxScreenshotLength = 500_000;
// Animated GIF or WebP screenshots are stored as uploaded, so they get more room.
export const maxAnimationLength = 1_500_000;
// Covers, icons and screenshots travel inline, so the whole request is capped.
export const maxPublishBytes = 4_500_000;
export const maxSections = 8;
const heading = z.string().trim().max(90);
const pageColour = z.string().regex(/^#[a-f\d]{6}$/i).optional();
const sectionId = z.string().regex(/^[\w-]{1,40}$/);
export const sectionBackgrounds = ['plain', 'tint', 'accent'] as const;
const background = z.enum(sectionBackgrounds).optional();
const screenshot = z
    .string()
    .max(maxAnimationLength)
    .regex(/^data:image\/(?:webp|gif);base64,[A-Za-z0-9+/]+=*$/);
export const sectionLayouts = {
    features: ['cards', 'list', 'alternating'],
    steps: ['columns', 'timeline'],
    gallery: ['grid', 'side-by-side', 'spotlight'],
    quotes: ['cards', 'single'],
    media: ['left', 'right'],
} as const;

export function isTemplateLink(value: string) {
    if (!/^https?:\/\//i.test(value) || /[\s\u0000-\u001f]/u.test(value)) return false;
    try {
        return Boolean(new URL(value).hostname);
    } catch {
        return false;
    }
}
const formatting = z
    .array(
        z.object({
            from: z.number().int().nonnegative(),
            to: z.number().int().positive(),
            bold: z.literal(true).optional(),
            italic: z.literal(true).optional(),
            href: z.string().max(2048).refine(isTemplateLink).optional(),
        }),
    )
    .max(256)
    .optional();
export type TextFormatting = NonNullable<z.infer<typeof formatting>>;
const featureItem = z.object({
    key: text(200),
    title: text(90),
    description: z.string().trim().max(220),
    icon,
});
export const sectionLimits = { features: 8, gallery: 4, steps: 4, quotes: 3, faq: 8 } as const;
const sectionFields = { id: sectionId, backgroundColor: pageColour };
export const pageSectionSchema = z.discriminatedUnion('type', [
    z.object({
        ...sectionFields,
        type: z.literal('features'),
        layout: z.enum(sectionLayouts.features).optional(),
        heading,
        background,
        items: z.array(featureItem).max(sectionLimits.features),
    }),
    z.object({
        ...sectionFields,
        type: z.literal('gallery'),
        layout: z.enum(sectionLayouts.gallery).optional(),
        heading,
        background,
        items: z
            .array(z.object({ image: screenshot, caption: z.string().trim().max(140) }))
            .max(sectionLimits.gallery),
    }),
    z.object({
        ...sectionFields,
        type: z.literal('steps'),
        layout: z.enum(sectionLayouts.steps).optional(),
        heading,
        background,
        items: z
            .array(z.object({ title: text(90), description: z.string().trim().max(220) }))
            .max(sectionLimits.steps),
    }),
    z.object({
        ...sectionFields,
        type: z.literal('quotes'),
        layout: z.enum(sectionLayouts.quotes).optional(),
        heading,
        background,
        items: z
            .array(z.object({ quote: text(400), name: text(80), role: z.string().trim().max(80) }))
            .max(sectionLimits.quotes),
    }),
    z.object({
        ...sectionFields, type: z.literal('media'), heading, background, layout: z.enum(sectionLayouts.media).optional(),
        image: screenshot, alt: z.string().trim().max(180), body: z.string().max(2000), formatting,
    }),
    z.object({
        ...sectionFields, type: z.literal('chat'), heading, background, question: text(2000), answer: text(3000),
    }),
    z.object({ ...sectionFields, type: z.literal('text'), heading, background, body: z.string().max(2000), formatting }),
    z.object({
        ...sectionFields,
        type: z.literal('faq'),
        heading,
        background,
        items: z.array(z.object({ question: text(160), answer: text(600) })).max(sectionLimits.faq),
    }),
    z.object({ ...sectionFields, type: z.literal('cta'), heading: text(120), body: z.string().max(300), formatting }),
]);
export type PageSection = z.infer<typeof pageSectionSchema>;
export type SectionType = PageSection['type'];
export const sectionMeta: Record<SectionType, { label: string; icon: string; description: string }> = {
    features: { label: 'Features', icon: 'i-lucide-layout-grid', description: 'What comes with the workspace' },
    gallery: { label: 'Screenshots', icon: 'i-lucide-images', description: 'Show the workspace in use' },
    steps: { label: 'How it works', icon: 'i-lucide-list-ordered', description: 'The first few steps' },
    quotes: { label: 'Testimonials', icon: 'i-lucide-quote', description: 'What people say about it' },
    media: { label: 'Image and text', icon: 'i-lucide-panels-left-bottom', description: 'An image or GIF beside a paragraph' },
    chat: { label: 'Example chat', icon: 'i-lucide-messages-square', description: 'Show a question and a sample answer' },
    text: { label: 'Text', icon: 'i-lucide-text', description: 'A heading and a paragraph' },
    faq: { label: 'FAQ', icon: 'i-lucide-circle-help', description: 'Answer common questions' },
    cta: { label: 'Call to action', icon: 'i-lucide-mouse-pointer-click', description: 'Ask visitors to sign up' },
};
export const templatePageSchema = z.object({
    title: text(100),
    byline: z.string().trim().max(100),
    headline: text(180),
    intro: z.string().max(1200),
    introFormatting: formatting,
    theme: z.enum(['auto', 'light', 'dark']).optional(),
    font: z.enum(['modern', 'editorial', 'friendly']).optional(),
    heroAlign: z.enum(['left', 'center']).optional(),
    heroHeight: z.enum(['short', 'standard', 'tall']).optional(),
    overlay: z.number().int().min(0).max(100).optional(),
    backdrop: z.enum(['gradient', 'pattern']).optional(),
    secondary: z.object({ label: text(40), target: sectionId }).optional(),
    cover: webp(800_000).nullable(),
    layout: pageLayout.optional(),
    icon,
    /** Overrides the theme colour on the page. */
    accent: pageColour,
    pageColor: pageColour,
    cardColor: pageColour,
    headingColor: pageColour,
    buttonColor: pageColour,
    heroColor: pageColour,
    /** Which point of the cover stays in view when it is cropped, in percent. */
    coverFocus: z
        .object({ x: z.number().int().min(0).max(100), y: z.number().int().min(0).max(100) })
        .optional(),
    /** Label of the sign-up buttons. */
    action: z.string().trim().max(40).optional(),
    sections: z.array(pageSectionSchema).max(maxSections),
}).superRefine((page, ctx) => {
    const ids = new Set(page.sections.map(s => s.id));
    if (ids.size !== page.sections.length)
        ctx.addIssue({ code: 'custom', path: ['sections'], message: 'Each section needs its own ID.' });
    if (page.secondary && !page.sections.some(section => section.id === page.secondary?.target && hasSectionContent(section)))
        ctx.addIssue({ code: 'custom', path: ['secondary', 'target'], message: 'Choose a section with content.' });
    function checkMarks(value: string, marks: TextFormatting | undefined, path: (string | number)[]) {
        let end = 0;
        for (const mark of marks ?? []) {
            if (mark.from < end || mark.to <= mark.from || mark.to > value.length || !(mark.bold || mark.italic || mark.href)) {
                ctx.addIssue({ code: 'custom', path, message: 'Invalid text formatting.' });
                return;
            }
            end = mark.to;
        }
    }
    checkMarks(page.intro, page.introFormatting, ['intro']);
    page.sections.forEach((section, i) => {
        if ('body' in section) checkMarks(section.body, section.formatting, ['sections', i, 'body']);
    });
});
export const setupSchema = z.object({
    models: WorkspaceModelChoicesSchema.optional(),
    appearance: appearanceSchema,
    plugins: z.array(text(128)).max(48),
    /** Offered to people instead of being turned on. Everything else in `plugins` is required. */
    optionalPlugins: z.array(text(128)).max(48).optional(),
    /** What each plugin adds, in the creator's words. */
    pluginDescriptions: z.record(text(128), z.string().trim().max(160)).optional(),
    tools: z.array(z.object({ name: text(128).regex(/^[A-Za-z0-9_-]+$/), included: z.boolean() })).max(256),
    connectors: z.array(text(128)).max(32),
    prompts: z.array(z.object({ id: text(128), title: text(150), text: text(12000) })).max(32),
});
export type TemplatePage = z.infer<typeof templatePageSchema>;
type PublicFeature = Omit<z.infer<typeof featureItem>, 'key'> & { category: HighlightCategory };
export type PublicSection =
    | Exclude<PageSection, { type: 'features' }>
    | (Omit<Extract<PageSection, { type: 'features' }>, 'items'> & { items: PublicFeature[] });
export function hasSectionContent(section: PublicSection | PageSection) {
    if ('items' in section) return section.items.length > 0;
    if (section.type === 'media') return !!section.image;
    if (section.type === 'chat') return !!section.question.trim() && !!section.answer.trim();
    return section.type === 'cta' || !!section.body.trim();
}
export type PublicTemplatePage = Omit<TemplatePage, 'sections'> & { sections: PublicSection[] };
export type Appearance = z.infer<typeof appearanceSchema>;
export type TemplateSetup = z.infer<typeof setupSchema>;
const publicationSchema = z.object({
    workspaceId: text(160),
    slug: templateSlug,
    page: templatePageSchema,
    setup: setupSchema,
});
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const publishSchema = publicationSchema.extend({ revision: revision.nullable() });
export const unpublishSchema = z.object({ workspaceId: publicationSchema.shape.workspaceId, revision });
/** Fingerprint of the plugin terms shown to a visitor. */
export const templateTermsSchema = z.string().regex(/^[a-f0-9]{32}$/);
export type Publication = z.infer<typeof publicationSchema>;

export function publicTemplatePage(page: TemplatePage, appearance?: Appearance): PublicTemplatePage {
    return {
        ...page,
        accent: page.accent ?? appearance?.light.primary,
        sections: page.sections.map((section) =>
            section.type === 'features'
                ? {
                      ...section,
                      items: section.items.map(({ key, title, description, icon }) => ({
                          category: highlightCategory(key),
                          title,
                          description,
                          icon,
                      })),
                  }
                : section,
        ),
    };
}
