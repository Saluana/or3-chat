import type { InjectionKey, Ref } from 'vue';
import { getDb } from '~/db/client';
import { listPrompts } from '~/db/prompts';
import { listSavedThemes } from '~/core/theme/saved-themes';
import { useUserThemeOverrides } from '~/core/theme/useUserThemeOverrides';
import { COLOR_TOKEN_REGISTRY, type RegisteredColorToken } from '~/theme/_shared/design-token-registry';
import type { ThemePlugin } from '~/theme/_shared/types';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { readTemplateToolExclusions } from '~/utils/chat/tool-preferences';
import { categories, maxTemplateSlugLength, type Appearance, type Category, type Choice, type TemplatePage } from '~~/shared/workspace-templates/schema';

export const templateInspectionTool = 'get_workspace_template';
export const templateDraftTool = 'edit_workspace_template';

export interface TemplateSwatch { label: string; color: string }
/** The workspace theme's colours, offered first by every page colour field. */
export const templateSwatchesKey: InjectionKey<Readonly<Ref<readonly TemplateSwatch[]>>> = Symbol('template-swatches');
export const neutralSwatches: TemplateSwatch[] = [
    { label: 'White', color: '#FFFFFF' },
    { label: 'Light grey', color: '#F4F4F5' },
    { label: 'Dark grey', color: '#3F3F46' },
    { label: 'Black', color: '#111111' },
];

export type TemplateSelections = Record<Category, string[]>;
type TemplateCatalogs = Record<Category, Choice[]>;
type ToolOwners = ReadonlyMap<string, string | undefined>;

export function slugifyTemplateLink(value: string) {
    return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '');
}

export function templateSlugFromTitle(title: string, suffix: string) {
    return slugifyTemplateLink(title).slice(0, maxTemplateSlugLength - suffix.length).replace(/-$/, '');
}

export function groupTemplateTools(catalogs: TemplateCatalogs, chosen: TemplateSelections, toolOwners: ToolOwners) {
    const plugins = new Map(catalogs.plugins.map(plugin => [plugin.id, { plugin, label: plugin.label, tools: [] as Choice[] }]));
    const builtIn = { plugin: null, label: 'Built-in tools', tools: [] as Choice[] };
    for (const tool of availableTemplateItems('tools', catalogs, chosen, toolOwners)) {
        const owner = toolOwners.get(tool.id);
        const group = owner ? plugins.get(owner) ?? builtIn : builtIn;
        group.tools.push(tool);
    }
    return [...plugins.values(), ...(builtIn.tools.length ? [builtIn] : [])];
}

export function availableTemplateItems(category: Category, catalogs: TemplateCatalogs, chosen: TemplateSelections, toolOwners: ToolOwners) {
    if (category !== 'tools') return catalogs[category];
    return catalogs.tools.filter(item => {
        const owner = toolOwners.get(item.id);
        return !owner || !catalogs.plugins.some(plugin => plugin.id === owner) || chosen.plugins.includes(owner);
    });
}

export function includedTemplateItems(catalogs: TemplateCatalogs, chosen: TemplateSelections, toolOwners: ToolOwners) {
    return categories.filter(category => category !== 'appearance').flatMap(category =>
        availableTemplateItems(category, catalogs, chosen, toolOwners)
            .filter(item => chosen[category].includes(item.id))
            .map(item => ({ ...item, key: category + '/' + item.id })),
    );
}

export function unavailableTemplateSelections(catalogs: TemplateCatalogs, chosen: TemplateSelections) {
    return {
        plugins: chosen.plugins.filter(id => !catalogs.plugins.some(item => item.id === id)),
        connectors: chosen.connectors.filter(id => !catalogs.connectors.some(item => item.id === id)),
    };
}

/** The CSS colour variables a template appearance resolves to: its base theme, then its overrides. */
export async function appearanceStyle(theme: ThemePlugin, palette: Appearance, mode: 'light' | 'dark') {
    const compiled = await theme.loadTheme(palette.base);
    const style: Record<string, string> = {};
    for (const block of (compiled?.cssVariables ?? '').split('}')) {
        const [selector = '', body = ''] = block.split('{');
        if (selector.includes('.dark') && mode !== 'dark') continue;
        for (const match of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) style[match[1]!] = match[2]!.trim();
    }
    for (const [key, color] of Object.entries(palette[mode]))
        style[COLOR_TOKEN_REGISTRY[key as RegisteredColorToken]] = color;
    // Resolve the sidebar against the preview palette instead of inheriting the app's computed color.
    const backgrounds = compiled?.backgrounds;
    const darkSidebarColor = mode === 'dark' ? backgrounds?.dark?.sidebar?.color : undefined;
    style['--app-sidebar-bg-color'] = (darkSidebarColor ?? backgrounds?.sidebar?.color) || 'initial';
    return style;
}

function sentence(value: string) {
    return value.charAt(0).toUpperCase() + value.slice(1);
}
function textFromDoc(node: unknown): string {
    if (!node || typeof node !== 'object') return '';
    const part = node as { text?: string; content?: unknown[]; type?: string };
    return part.text ?? (part.content ?? []).map(textFromDoc).join(part.type === 'doc' ? '\n' : '');
}
function colors(value: Record<string, unknown> | undefined) {
    return Object.fromEntries(
        Object.entries(value ?? {}).filter(
            ([key, v]) =>
                value?.enabled &&
                Object.hasOwn(COLOR_TOKEN_REGISTRY, key) &&
                typeof v === 'string' &&
                /^#[a-f\d]{3,8}$/i.test(v),
        ),
    ) as Record<string, string>;
}
function toolSummary(description: string) {
    const line = description.trim().split('\n', 1)[0] ?? '';
    const summary = line.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? line;
    if (summary.length <= 220) return summary;
    return summary.slice(0, 219).replace(/\s+\S*$/, '').trimEnd() + '…';
}
export function useWorkspaceTemplateInventory() {
    const config = useRuntimeConfig();
    const theme = useNuxtApp().$theme as ThemePlugin;
    const overrides = useUserThemeOverrides();
    const { listTools } = useToolRegistry();
    return async (id: string, workspaceName: string, displayName: string, assertCurrent: () => void) => {
        const db = getDb();
        const [editor, prompts, presets, excludedTools] = await Promise.all([
            $fetch<unknown, '/api/workspace-templates/editor'>('/api/workspace-templates/editor'),
            listPrompts(),
            listSavedThemes(db),
            readTemplateToolExclusions(db),
        ]);
        assertCurrent();
        if (editor.workspace !== id) throw new Error('The active workspace changed.');
        const base = theme.activeTheme.value;
        const modes = {
            light: colors(overrides.light.value.colors),
            dark: colors(overrides.dark.value.colors),
        };
        const appearances: Record<string, Appearance> = { current: { base, ...modes } };
        const options: Choice[] = [{ id: 'current', label: 'Current workspace', description: base }];
        const disabled = config.public.or3.site.disabledThemes;
        for (const t of theme.availableThemes ?? []) {
            if (disabled.includes(t.name)) continue;
            appearances[t.name] = { base: t.name, light: {}, dark: {} };
            options.push({ id: t.name, label: t.displayName || t.name, description: '' });
        }
        for (const preset of presets) {
            if (disabled.includes(preset.baseTheme)) continue;
            appearances[preset.id] = {
                base: preset.baseTheme,
                light: colors(preset.light.colors),
                dark: colors(preset.dark.colors),
            };
            options.push({ id: preset.id, label: preset.name, description: preset.baseTheme });
        }
        const templateTools = listTools.value.filter((tool) =>
            ![templateInspectionTool, templateDraftTool].includes(tool.definition.function.name)
            && !tool.requiresChatOptIn && !tool.chatOptInKey);
        const catalogs: TemplateCatalogs = {
            appearance: options,
            plugins: editor.plugins,
            connectors: editor.connectors,
            tools: templateTools
                .map((t) => ({
                    id: t.definition.function.name,
                    label: t.definition.ui?.label || sentence(t.definition.function.name.replaceAll('_', ' ')),
                    description: toolSummary(
                        t.definition.ui?.descriptionHint ||
                        t.definition.description ||
                        t.definition.function.description ||
                        '',
                    ),
                })),
            prompts: prompts
                .map((p) => ({ id: p.id, label: p.title, description: textFromDoc(p.content) }))
                .filter((p) => p.description.trim()),
        };
        const prev = editor.previous;
        const chosen: TemplateSelections = {
            appearance: ['current'],
            plugins: prev?.setup.plugins ?? editor.plugins.map((i) => i.id),
            tools: prev
                ? prev.setup.tools.filter((t) => t.included).map((t) => t.name)
                : templateTools
                      .filter((t) => t.enabled.value && !excludedTools.includes(t.definition.function.name))
                      .map((t) => t.definition.function.name),
            connectors: prev?.setup.connectors ?? [],
            prompts: prev?.setup.prompts.map((p) => p.id) ?? [],
        };
        if (prev) {
            appearances.published = prev.setup.appearance;
            catalogs.appearance.push({
                id: 'published',
                label: prev.live ? 'Published appearance' : 'Saved template appearance',
                description: prev.setup.appearance.base,
            });
            chosen.appearance = ['published'];
        }
        const page: TemplatePage = prev?.page ?? {
            title: workspaceName,
            byline: displayName,
            headline: '',
            intro: '',
            cover: null,
            sections: [],
        };
        const slug = prev?.slug ?? templateSlugFromTitle(workspaceName, editor.suffix);
        const toolOwners = new Map(templateTools.map(tool => [tool.definition.function.name, tool.ownerPluginId]));
        return { editor, appearances, catalogs, chosen, page, slug, toolOwners };
    };
}
