import { z } from 'zod';
import {
    categories, isTemplateHighlightIncluded, maxSections, pageSectionSchema,
    templatePageSchema, templateSlug, type TemplatePage,
} from '~~/shared/workspace-templates/schema';
import { changeDraft, loadDraft } from '~/components/dashboard/templates/template-drafts';
import {
    includedTemplateItems, unavailableTemplateSelections, templateSlugFromTitle, useWorkspaceTemplateInventory,
    templateInspectionTool, templateDraftTool, type TemplateSelections,
} from '~/components/dashboard/templates/template-inventory';
import { withIncludedTemplateHighlights } from '~/components/dashboard/templates/template-sections';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { captureWorkspaceOperation, workspaceToolsAvailable } from './workspace-access';
import { defineTool, useToolRegistry, type ToolExecutionContext } from './tools-public';
import { registerToolCard } from './tool-cards-public';
import { defineAsyncComponent, watch } from 'vue';
import type { JsonSchemaObject } from '~~/shared/chat/tool-schema';

const page = templatePageSchema.shape;
const settings = z.strictObject({
    appearance: z.string().max(128).optional(),
    plugins: z.array(z.string().max(128)).max(48).optional(),
    tools: z.array(z.string().max(128)).max(256).optional(),
    connectors: z.array(z.string().max(128)).max(32).optional(),
    prompts: z.array(z.string().max(128)).max(32).optional(),
});
const draftEdit = z.strictObject({
    title: page.title.optional(),
    byline: page.byline.optional(),
    headline: page.headline.optional(),
    intro: page.intro.optional(),
    action: page.action,
    layout: page.layout,
    theme: page.theme,
    font: page.font,
    heroAlign: page.heroAlign,
    heroHeight: page.heroHeight,
    overlay: page.overlay,
    backdrop: page.backdrop,
    accent: page.accent,
    pageColor: page.pageColor,
    cardColor: page.cardColor,
    headingColor: page.headingColor,
    buttonColor: page.buttonColor,
    heroColor: page.heroColor,
    slug: templateSlug.optional(),
    settings: settings.optional(),
    section: pageSectionSchema.optional(),
    removeSectionId: z.string().max(40).optional(),
});

function tool(name: string, label: string, description: string, parameters: JsonSchemaObject) {
    return defineTool({
        type: 'function',
        function: { name, description, parameters },
        ui: { label, icon: 'i-lucide-layout-template', category: 'Workspace templates' },
    });
}

export function registerWorkspaceTemplateTools() {
    const { data } = useSessionContext({ autoLoad: false });
    const loadInventory = useWorkspaceTemplateInventory();
    const registry = useToolRegistry();
    const ownerWorkspace = () => data.value?.workspaceTemplatesEnabled === true && data.value.session?.role === 'owner'
        ? data.value.session.workspace?.id : undefined;
    const available = (context: Parameters<typeof workspaceToolsAvailable>[0]) =>
        ownerWorkspace() === context.workspaceId && workspaceToolsAvailable(context);
    const options = { runtime: 'client', available } as const;

    async function contextFor(context: ToolExecutionContext) {
        const scope = captureWorkspaceOperation(context);
        const session = data.value?.session;
        const user = session?.user;
        const workspace = session?.workspace;
        if (!user || !workspace || context.projectId) throw new Error('Use a regular chat in a workspace you own.');
        function assertCurrent() {
            scope.assertCurrent('write');
            if (!available(context) || data.value?.session?.user?.id !== user?.id)
                throw new Error('The originating workspace is no longer active.');
        }
        await context.assertToolAuthorized?.();
        assertCurrent();
        const key = `${user.id}:${workspace.id}`;
        const [draft, inventory] = await Promise.all([
            loadDraft(key),
            loadInventory(workspace.id, workspace.name, user.displayName ?? '', assertCurrent),
        ]);
        assertCurrent();
        return { key, draft, inventory, workspace, assertCurrent };
    }

    async function inspectTemplate(_: unknown, context: ToolExecutionContext) {
        const { draft, inventory } = await contextFor(context);
        const { cover, icon, sections, ...copy } = draft?.page ?? inventory.page;
        return JSON.stringify({
            page: copy,
            sections: sections.map(section => {
                if (section.type === 'media' || section.type === 'gallery')
                    return { id: section.id, type: section.type, heading: section.heading };
                if (section.type === 'features') return {
                    ...section, items: section.items.map(({ key, title, description }) => ({ key, title, description })),
                };
                return section;
            }),
            hasCover: !!cover,
            hasIcon: !!icon,
            slug: inventory.editor.previous?.live ? inventory.slug : draft?.settings?.slug ?? inventory.slug,
            published: !!inventory.editor.previous?.live,
            selected: draft?.settings?.chosen ?? inventory.chosen,
            choices: Object.fromEntries(categories.map(category => [
                category, inventory.catalogs[category].map(({ id, label }) => ({ id, label })),
            ])),
        });
    }

    async function draftTemplate(args: Record<string, unknown>, context: ToolExecutionContext) {
        const { key, draft, inventory, workspace, assertCurrent } = await contextFor(context);
        const { settings: selections, slug, section, removeSectionId, ...changes } = draftEdit.parse(args);
        if (slug && inventory.editor.previous?.live && slug !== inventory.slug)
            throw new Error('The published link already has a fixed address.');
        if (section?.type === 'media' || section?.type === 'gallery')
            throw new Error('Add or edit images with Edit page.');
        const chosen: TemplateSelections = { ...(draft?.settings?.chosen ?? inventory.chosen) };
        if (selections) for (const category of categories) {
            const value = selections[category];
            if (value === undefined) continue;
            const ids = [...new Set(typeof value === 'string' ? [value] : value)];
            if (ids.some(id => !inventory.catalogs[category].some(item => item.id === id)))
                throw new Error('Choose available IDs from get_workspace_template for ' + category + '.');
            chosen[category] = ids;
        }
        const next: TemplatePage = { ...(draft?.page ?? inventory.page), ...changes };
        if (changes.intro !== undefined) delete next.introFormatting;
        if (removeSectionId) {
            next.sections = next.sections.filter(item => item.id !== removeSectionId);
            if (next.secondary?.target === removeSectionId) delete next.secondary;
        }
        if (section) {
            const index = next.sections.findIndex(item => item.id === section.id);
            if (index === -1) next.sections = [...next.sections, section];
            else next.sections = next.sections.map(item => item.id === section.id ? section : item);
        }
        if (next.sections.length > maxSections) throw new Error('The template can have up to eight sections.');
        const included = new Set(includedTemplateItems(inventory.catalogs, chosen, inventory.toolOwners).map(item => item.key));
        if (section?.type === 'features' && section.items.some(item => !isTemplateHighlightIncluded(item.key, included)))
            throw new Error('Select the highlighted item first, or use a custom highlight.');
        const reconciled = withIncludedTemplateHighlights(next, included);
        const previous = inventory.editor.previous;
        const suffix = inventory.editor.suffix;
        const editableSlug = previous && suffix && inventory.slug.endsWith(suffix)
            ? inventory.slug.slice(0, -suffix.length)
            : inventory.slug;
        const slugEdited = !!slug || (draft?.settings?.slugEdited ?? (!!draft?.settings?.slug && draft.settings.slug !== inventory.slug));
        const nextSlug = previous?.live ? editableSlug
            : slug ?? (slugEdited && draft?.settings ? draft.settings.slug
                : previous ? editableSlug : templateSlugFromTitle(next.title, suffix));
        const unchanged = !Object.keys(args).length && reconciled === next ? draft?.cardId : undefined;
        const cardId = unchanged ?? crypto.randomUUID();
        if (!unchanged) {
            await context.assertToolAuthorized?.();
            await changeDraft(key, current => {
                assertCurrent();
                if ((current?.version ?? current?.saved) !== (draft?.version ?? draft?.saved))
                    throw new Error('The draft changed while you were editing it. Inspect it again.');
                return { page: reconciled, settings: { ...draft?.settings, chosen, slug: nextSlug, slugEdited }, cardId };
            });
        }
        assertCurrent();
        const checked = templatePageSchema.safeParse(reconciled);
        const issues = checked.success ? [] : checked.error.issues.map(issue => issue.path.join('.'));
        const unavailable = unavailableTemplateSelections(inventory.catalogs, chosen);
        if (unavailable.plugins.length) issues.push('settings.plugins');
        if (unavailable.connectors.length) issues.push('settings.connectors');
        if (!previous?.live && !templateSlug.safeParse(nextSlug.replace(/-$/, '') + suffix).success) issues.push('slug');
        return JSON.stringify({
            workspaceId: workspace.id, cardId, title: reconciled.title,
            readyForReview: issues.length === 0,
            ...(issues.length ? { missingOrInvalid: issues } : {}),
        });
    }

    const stop = watch(ownerWorkspace, (workspace, _, onCleanup) => {
        if (!workspace) return;
        const inspect = registry.registerTool(tool(
            templateInspectionTool, 'Inspect workspace template',
            'Inspect the active workspace’s unpublished template page and available setup choices. Use these IDs when editing. Cover and screenshots are edited in the visual editor.',
            { type: 'object', properties: {}, additionalProperties: false },
        ), inspectTemplate, options);
        const edit = registry.registerTool(tool(
            templateDraftTool, 'Draft workspace template',
            'Save unpublished workspace template edits and show the preview with Edit page and a user-controlled publish confirmation. Inspect the template first. Omitted fields stay unchanged. Settings arrays replace the selection for that category and drop highlights for removed items. Pass a section with a new ID to append it, or its existing ID to replace it. Write custom features with keys starting custom/. Use the visual editor for imagery. Call without edits to show the current draft. The user has to click Confirm publish in chat; this tool never publishes.',
            z.toJSONSchema(draftEdit, { target: 'draft-7' }) as JsonSchemaObject,
        ), draftTemplate, options);
        onCleanup(() => { edit.dispose(); inspect.dispose(); });
    }, { immediate: true });

    const card = registerToolCard({
        tool: templateDraftTool,
        card: { mount() {}, component: defineAsyncComponent(() => import('~/components/chat/tool-cards/WorkspaceTemplateToolCard.vue')) },
        label: 'Workspace template draft',
        chrome: 'none',
    });
    return () => {
        stop();
        card.dispose();
    };
}
