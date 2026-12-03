<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue';
import { DASHBOARD_SUBPAGE_KEY } from '~/core/dashboard/dashboard-navigation-types';
import {
    categories,
    categoryIcons,
    publicTemplatePage,
    labels,
    templateSlug,
    type Category,
    type Choice,
    type TemplatePage,
    type TemplateSetup,
    type Appearance,
} from '~~/shared/workspace-templates/schema';
import { subscribeActiveWorkspaceDb, getActiveWorkspaceId } from '~/db/client';
import { listPrompts } from '~/db/prompts';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { useUserThemeOverrides } from '~/core/theme/useUserThemeOverrides';
import { COLOR_TOKEN_REGISTRY } from '~/theme/_shared/design-token-registry';
import type { ThemePlugin } from '~/theme/_shared/types';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { listSavedThemes } from '~/core/theme/saved-themes';
import { getDb } from '~/db/client';
import TemplatePicker from './TemplatePicker.vue';
import TemplateLanding from './TemplateLanding.vue';

const config = useRuntimeConfig();
const toast = useToast();
const session = useSessionContext().data;
const workspace = computed(() => session.value?.session?.workspace);
const { listTools } = useToolRegistry();
const theme = useNuxtApp().$theme as ThemePlugin;
const overrides = useUserThemeOverrides();
const catalogs = ref<Record<Category, Choice[]>>({
    appearance: [],
    plugins: [],
    tools: [],
    connectors: [],
    prompts: [],
});
const chosen = ref<Record<Category, string[]>>({
    appearance: ['current'],
    plugins: [],
    tools: [],
    connectors: [],
    prompts: [],
});
const appearances = ref<Record<string, Appearance>>({});
const step = ref<'setup' | 'publish'>('setup'),
    picker = ref<Category | null>(null),
    error = ref(''),
    busy = ref(false),
    ready = ref(false);
const subpage = inject(DASHBOARD_SUBPAGE_KEY, null);
watch([picker, step], ([category, current]) => {
    if (!subpage) return;
    subpage.value = category
        ? {
              title: labels[category],
              back: () => {
                  picker.value = null;
              },
          }
        : current === 'publish'
          ? {
                title: 'Publish template',
                back: () => {
                    step.value = 'setup';
                },
            }
          : null;
});
onBeforeUnmount(() => {
    if (subpage) subpage.value = null;
});
const slug = ref(''),
    publishedSlug = ref(''),
    referrals = ref(0);
const page = ref<TemplatePage>({ title: '', byline: '', headline: '', intro: '', features: [], cover: null });
const previewPage = computed(() =>
    publicTemplatePage(page.value, appearances.value[chosen.value.appearance[0]!]),
);
const toolOwners = computed(
    () => new Map(listTools.value.map((tool) => [tool.definition.function.name, tool.ownerPluginId])),
);
function availableItems(category: Category) {
    const entries = catalogs.value[category];
    if (category !== 'tools') return entries;
    return entries.filter((item) => {
        const owner = toolOwners.value.get(item.id);
        return (
            !owner ||
            !catalogs.value.plugins.some((plugin) => plugin.id === owner) ||
            chosen.value.plugins.includes(owner)
        );
    });
}
const included = computed(() =>
    categories
        .filter((c) => c !== 'appearance')
        .flatMap((c) =>
            availableItems(c)
                .filter((i) => chosen.value[c].includes(i.id))
                .map((i) => ({ ...i, key: c + '/' + i.id })),
        ),
);
const expandedPreview = ref(false);
const url = computed(
    () => publishedSlug.value && new URL('/s/' + publishedSlug.value, window.location.origin).href,
);
async function copyLink() {
    try {
        await navigator.clipboard.writeText(url.value);
        toast.add({ title: 'Link copied' });
    } catch (e) {
        fail(e);
    }
}
const headers = { 'x-or3-cloud-intent': 'mutation', 'x-or3-admin-intent': 'admin' };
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
function summary(c: Category) {
    return (
        availableItems(c)
            .filter((i) => chosen.value[c].includes(i.id))
            .map((i) => i.label)
            .join(', ') || 'None selected'
    );
}
function fail(e: unknown) {
    error.value =
        (e as { data?: { statusMessage?: string } })?.data?.statusMessage ||
        (e instanceof Error ? e.message : 'Try again.');
}
const activeDb = ref(getActiveWorkspaceId());
onScopeDispose(
    subscribeActiveWorkspaceDb((event) => {
        activeDb.value = event.newWorkspaceId;
    }),
);
watch(
    [() => workspace.value?.id, activeDb],
    async ([id, dbId], _, cleanup) => {
        let current = true;
        cleanup(() => {
            current = false;
        });
        ready.value = false;
        picker.value = null;
        step.value = 'setup';
        error.value = '';
        if (!id || id !== dbId || session.value?.session?.role !== 'owner') return;
        try {
            const [editor, prompts, presets] = await Promise.all([
                $fetch('/api/workspace-templates/editor'),
                listPrompts(),
                listSavedThemes(getDb()),
            ]);
            if (!current || getActiveWorkspaceId() !== id || editor.workspace !== id) return;
            const base = theme.activeTheme.value;
            const modes = {
                light: colors(overrides.light.value.colors),
                dark: colors(overrides.dark.value.colors),
            };
            appearances.value = { current: { base, ...modes } };
            const options: Choice[] = [{ id: 'current', label: 'Current workspace', description: base }];
            const disabled = config.public.or3.site.disabledThemes ?? [];
            for (const t of theme.availableThemes ?? []) {
                if (disabled.includes(t.name)) continue;
                appearances.value[t.name] = { base: t.name, light: {}, dark: {} };
                options.push({ id: t.name, label: t.displayName || t.name, description: '' });
            }
            for (const preset of presets) {
                if (disabled.includes(preset.baseTheme)) continue;
                appearances.value[preset.id] = {
                    base: preset.baseTheme,
                    light: colors(preset.light.colors),
                    dark: colors(preset.dark.colors),
                };
                options.push({ id: preset.id, label: preset.name, description: preset.baseTheme });
            }
            catalogs.value = {
                appearance: options,
                plugins: editor.plugins,
                connectors: editor.connectors,
                tools: listTools.value
                    .filter((t) => !t.requiresChatOptIn && !t.chatOptInKey)
                    .map((t) => ({
                        id: t.definition.function.name,
                        label: t.definition.function.name.replaceAll('_', ' '),
                        description: (
                            t.definition.description ||
                            t.definition.function.description ||
                            ''
                        ).slice(0, 220),
                    })),
                prompts: prompts
                    .map((p) => ({ id: p.id, label: p.title, description: textFromDoc(p.content) }))
                    .filter((p) => p.description.trim()),
            };
            const prev = editor.previous;
            chosen.value = {
                appearance: ['current'],
                plugins: prev?.setup.plugins ?? editor.plugins.map((i) => i.id),
                tools: prev
                    ? prev.setup.tools.filter((t) => t.included).map((t) => t.name)
                    : listTools.value
                          .filter((t) => t.enabled.value && !t.requiresChatOptIn && !t.chatOptInKey)
                          .map((t) => t.definition.function.name),
                connectors: prev?.setup.connectors ?? [],
                prompts: prev?.setup.prompts.map((p) => p.id) ?? [],
            };
            if (prev) {
                appearances.value.published = prev.setup.appearance;
                catalogs.value.appearance.push({
                    id: 'published',
                    label: 'Published appearance',
                    description: prev.setup.appearance.base,
                });
                chosen.value.appearance = ['published'];
            }
            page.value = prev?.page ?? {
                title: workspace.value!.name,
                byline: session.value?.session?.user?.displayName ?? '',
                headline: '',
                intro: '',
                cover: null,
                features: [],
            };
            slug.value =
                prev?.slug ??
                (workspace
                    .value!.name.toLowerCase()
                    .replace(/[^a-z0-9]+/g, '-')
                    .replace(/^-|-$/g, '') ||
                    'workspace');
            publishedSlug.value = prev?.slug ?? '';
            referrals.value = editor.referrals;
            ready.value = true;
        } catch (e) {
            if (current) fail(e);
        }
    },
    { immediate: true },
);
function feature(key: string) {
    const item = included.value.find((i) => i.key === key);
    if (item && !page.value.features.some((f) => f.key === key))
        page.value.features.push({
            key,
            title: item.label,
            description: item.key.startsWith('prompts/') ? '' : item.description.slice(0, 220),
        });
}
function publishStep() {
    page.value.features = page.value.features.filter((f) => included.value.some((i) => i.key === f.key));
    if (!page.value.features.length) included.value.slice(0, 3).forEach((i) => feature(i.key));
    step.value = 'publish';
}
async function cover(event: Event) {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const id = workspace.value?.id;
    try {
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 12_000_000)
            throw new Error('Choose a JPG, PNG or WebP under 12 MB.');
        const img = await createImageBitmap(file);
        try {
            const canvas = document.createElement('canvas'),
                ratio = Math.min(1, 1200 / Math.max(img.width, img.height));
            canvas.width = Math.max(1, Math.round(img.width * ratio));
            canvas.height = Math.max(1, Math.round(img.height * ratio));
            canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
            const data = canvas.toDataURL('image/webp', 0.78);
            if (data.length > 800000) throw new Error('Choose a smaller cover.');
            if (workspace.value?.id === id) page.value.cover = data;
        } finally {
            img.close();
        }
    } catch (e) {
        fail(e);
    }
}
function moveFeature(i: number) {
    if (i > 0) {
        const [item] = page.value.features.splice(i, 1);
        page.value.features.splice(i - 1, 0, item!);
    }
}
async function publish() {
    if (!workspace.value || busy.value) return;
    const workspaceId = workspace.value.id;
    busy.value = true;
    error.value = '';
    try {
        const setup: TemplateSetup = {
            appearance: appearances.value[chosen.value.appearance[0]!]!,
            plugins: chosen.value.plugins,
            connectors: chosen.value.connectors,
            tools: catalogs.value.tools.map((t) => ({
                name: t.id,
                included: included.value.some((item) => item.key === 'tools/' + t.id),
            })),
            prompts: catalogs.value.prompts
                .filter((p) => chosen.value.prompts.includes(p.id))
                .map((p) => ({ id: p.id, title: p.label, text: p.description })),
        };
        const res = await $fetch('/api/workspace-templates/publish', {
            method: 'POST',
            headers,
            body: { workspaceId, slug: slug.value, page: page.value, setup },
        });
        if (workspace.value?.id === workspaceId) {
            publishedSlug.value = res.slug;
            slug.value = res.slug;
        }
    } catch (e) {
        fail(e);
    } finally {
        busy.value = false;
    }
}
async function unpublish() {
    if (!window.confirm('Unpublish this template link?')) return;
    busy.value = true;
    try {
        await $fetch('/api/workspace-templates/unpublish', {
            method: 'POST',
            headers,
            body: { workspaceId: workspace.value?.id },
        });
        publishedSlug.value = '';
    } catch (e) {
        fail(e);
    } finally {
        busy.value = false;
    }
}
</script>
<template>
    <div class="space-y-4 p-4 sm:p-6">
        <UAlert v-if="error" color="error" :title="error" />
        <p v-if="session?.session?.role !== 'owner'" class="supporting-text">
            Open a workspace you own to share a template.
        </p>
        <template v-else-if="ready">
            <TemplatePicker
                v-if="picker"
                :key="picker"
                :category="picker"
                :items="availableItems(picker)"
                :selected="
                    chosen[picker].filter((id) => availableItems(picker!).some((item) => item.id === id))
                "
                :appearances="appearances"
                @done="
                    (ids) => {
                        if (picker) chosen[picker] = ids;
                        picker = null;
                    }
                "
            />
            <template v-else-if="step === 'setup'">
                <div class="section-card divide-y divide-default">
                    <UButton
                        v-for="c in categories"
                        :key="c"
                        :icon="categoryIcons[c]"
                        color="neutral"
                        variant="ghost"
                        class="w-full justify-start py-3 text-left"
                        trailing-icon="i-lucide-chevron-right"
                        :ui="{ trailingIcon: 'ms-auto' }"
                        @click="picker = c"
                    >
                        <span class="min-w-0"
                            ><strong class="block">{{ labels[c] }}</strong
                            ><span class="supporting-text block truncate">{{ summary(c) }}</span></span
                        >
                    </UButton>
                </div>
                <UButton @click="publishStep">Continue to publishing</UButton>
            </template>
            <template v-else>
                <div class="grid gap-5 lg:grid-cols-2">
                    <form class="min-w-0 space-y-3" @submit.prevent="publish">
                        <UFormField label="Title"
                            ><UInput v-model="page.title" required :maxlength="100" class="w-full"
                        /></UFormField>
                        <UFormField label="Byline"
                            ><UInput v-model="page.byline" :maxlength="100" class="w-full"
                        /></UFormField>
                        <UFormField label="Headline"
                            ><UInput v-model="page.headline" required :maxlength="180" class="w-full"
                        /></UFormField>
                        <UFormField label="Introduction"
                            ><UTextarea v-model="page.intro" :maxlength="1200" class="w-full"
                        /></UFormField>
                        <UFormField label="Cover"
                            ><UInput type="file" accept="image/png,image/jpeg,image/webp" @change="cover"
                        /></UFormField>
                        <UButton v-if="page.cover" variant="link" @click="page.cover = null"
                            >Remove cover</UButton
                        >
                        <UFormField label="Featured items"
                            ><USelectMenu
                                :model-value="undefined"
                                value-key="value"
                                :items="
                                    included
                                        .filter((i) => !page.features.some((f) => f.key === i.key))
                                        .map((i) => ({ label: i.label, value: i.key }))
                                "
                                :disabled="page.features.length >= 8"
                                placeholder="Add an item"
                                @update:model-value="(key) => key && feature(key)"
                        /></UFormField>
                        <div v-for="(f, i) in page.features" :key="f.key" class="section-card space-y-2">
                            <UInput
                                v-model="f.title"
                                required
                                aria-label="Feature title"
                                :maxlength="90"
                                class="w-full"
                            />
                            <UTextarea
                                v-model="f.description"
                                required
                                aria-label="Feature description"
                                placeholder="What can someone do with this?"
                                :maxlength="220"
                                class="w-full"
                            />
                            <UButton
                                v-if="i"
                                variant="ghost"
                                aria-label="Move up"
                                icon="i-lucide-arrow-up"
                                @click="moveFeature(i)"
                            />
                            <UButton
                                variant="ghost"
                                aria-label="Remove featured item"
                                icon="i-lucide-x"
                                @click="page.features.splice(i, 1)"
                            />
                        </div>
                        <UFormField label="Link"
                            ><UInput
                                v-model="slug"
                                :disabled="!!publishedSlug"
                                aria-label="Public link slug"
                                class="w-full"
                        /></UFormField>
                        <UButton
                            type="submit"
                            :loading="busy"
                            :disabled="!templateSlug.safeParse(slug).success"
                            >{{ publishedSlug ? 'Update page' : 'Publish' }}</UButton
                        >
                    </form>
                    <div class="min-w-0 self-start space-y-2">
                        <div class="overflow-hidden rounded-lg border border-default">
                            <TemplateLanding :page="previewPage" preview />
                        </div>
                        <UButton variant="outline" icon="i-lucide-monitor" @click="expandedPreview = true"
                            >Desktop preview</UButton
                        >
                        <UModal v-model:open="expandedPreview" fullscreen title="Desktop preview"
                            ><template #body><TemplateLanding :page="previewPage" preview /></template
                        ></UModal>
                    </div>
                </div>
                <div v-if="url" class="section-card flex flex-wrap items-center gap-3">
                    <NuxtLink :to="'/s/' + publishedSlug" target="_blank">{{ url }}</NuxtLink
                    ><UButton variant="outline" @click="copyLink">Copy link</UButton
                    ><span>{{ referrals }} referred signups</span
                    ><UButton variant="link" :disabled="busy" @click="unpublish">Unpublish</UButton>
                </div>
            </template>
        </template>
        <p v-else-if="!error" class="supporting-text">Loading workspace…</p>
    </div>
</template>
