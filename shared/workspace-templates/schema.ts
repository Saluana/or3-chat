import { z } from 'zod';
import { COLOR_TOKEN_REGISTRY } from '../../app/theme/_shared/design-token-registry';

export const templateSlug = z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(80);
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
export const labels: Record<Category, string> = {
    appearance: 'Appearance',
    plugins: 'Plugins',
    tools: 'Tools',
    connectors: 'Connectors',
    prompts: 'System prompts',
};
export const categoryIcons: Record<Category, string> = {
    appearance: 'i-lucide-palette',
    plugins: 'i-lucide-blocks',
    tools: 'i-lucide-wrench',
    connectors: 'i-lucide-plug',
    prompts: 'i-lucide-message-square',
};
export interface Choice {
    id: string;
    label: string;
    description: string;
}
export const templatePageSchema = z.object({
    title: text(100),
    byline: z.string().trim().max(100),
    headline: text(180),
    intro: z.string().trim().max(1200),
    cover: z
        .string()
        .max(800_000)
        .regex(/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/)
        .nullable(),
    features: z.array(z.object({ key: text(200), title: text(90), description: text(220) })).max(8),
});
export const setupSchema = z.object({
    appearance: appearanceSchema,
    plugins: z.array(text(128)).max(48),
    tools: z.array(z.object({ name: text(128).regex(/^[A-Za-z0-9_-]+$/), included: z.boolean() })).max(256),
    connectors: z.array(text(128)).max(32),
    prompts: z.array(z.object({ id: text(128), title: text(150), text: text(12000) })).max(32),
});
export type TemplatePage = z.infer<typeof templatePageSchema>;
export type PublicTemplatePage = Omit<TemplatePage, 'features'> & {
    accent?: string;
    features: Array<{ title: string; description: string; category: Category }>;
};
export type Appearance = z.infer<typeof appearanceSchema>;
export type TemplateSetup = z.infer<typeof setupSchema>;
export const publishSchema = z.object({
    workspaceId: text(160),
    slug: templateSlug,
    page: templatePageSchema,
    setup: setupSchema,
});
export type Publication = z.infer<typeof publishSchema>;

export function publicTemplatePage(page: TemplatePage, appearance?: Appearance): PublicTemplatePage {
    return {
        ...page,
        accent: appearance?.light.primary,
        features: page.features.map(({ key, title, description }) => ({
            category: key.split('/')[0] as Category,
            title,
            description,
        })),
    };
}
