<template>
    <nav ref="nav" class="flex-1 overflow-y-auto overflow-x-hidden p-2" aria-label="Admin pages">
        <section
            v-for="group in groupedLinks"
            :key="group.section"
            class="mb-3 last:mb-0"
            :aria-labelledby="`${headingId}-${group.slug}`"
        >
            <!-- Collapsing keeps the headings' space, so no icon moves. -->
            <h2
                :id="`${headingId}-${group.slug}`"
                class="whitespace-nowrap px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)] transition-opacity duration-200"
                :class="isDesktop && collapsed ? 'opacity-0' : 'opacity-60'"
            >
                {{ group.section }}
            </h2>
            <div class="space-y-1">
                <UTooltip v-for="link in group.links" :key="link.to" :text="link.label" :disabled="!(isDesktop && collapsed)" :content="{ side: 'right' }">
                    <NuxtLink
                        :to="link.to"
                        :aria-current="isActive(link.to) ? 'page' : undefined"
                        class="group flex scroll-my-2 items-center gap-3 overflow-hidden px-3 text-sm font-medium rounded-[var(--md-border-radius-small,var(--md-sys-shape-corner-small,4px))] transition-colors hover:bg-[var(--md-primary)]/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--md-primary)]"
                        :class="[
                            isActive(link.to)
                                ? 'bg-[var(--md-primary)]/15 text-[var(--md-primary)]'
                                : 'text-[var(--md-on-surface-variant)]',
                            isDesktop ? 'py-2' : 'py-3',
                        ]"
                        @click="$emit('navigate')"
                    >
                        <UIcon
                            v-if="link.icon"
                            :name="link.icon"
                            class="w-5 h-5 flex-shrink-0 transition-opacity"
                            :class="isActive(link.to) ? '' : 'opacity-70 group-hover:opacity-100'"
                        />
                        <span class="flex-1 whitespace-nowrap transition-opacity duration-200" :class="{ 'opacity-0': isDesktop && collapsed }">
                            {{ link.label }}
                        </span>
                    </NuxtLink>
                </UTooltip>
            </div>
        </section>
    </nav>
</template>

<script setup lang="ts">
import { computed, onMounted, useId, useTemplateRef, watch } from 'vue';

const headingId = useId();
interface NavLink {
    label: string;
    to: string;
    icon: string;
    section?: string;
}

const props = withDefaults(
    defineProps<{
        links: NavLink[];
        activePath: string;
        collapsed?: boolean;
        density?: 'mobile' | 'desktop';
    }>(),
    {
        collapsed: false,
        density: 'desktop',
    }
);

defineEmits<{
    navigate: [];
}>();

// A short window may hide the current page's link below the fold. Plugin pages join the list later and push it down.
const nav = useTemplateRef<HTMLElement>('nav');
const showCurrent = () => nav.value?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
onMounted(showCurrent);
watch(() => props.links.length, showCurrent, { flush: 'post' });

const isDesktop = computed(() => props.density === 'desktop');
const groupedLinks = computed(() => {
    const groups = new Map<string, NavLink[]>();
    for (const link of props.links) {
        const section = link.section || 'Admin';
        const links = groups.get(section) ?? [];
        links.push(link);
        groups.set(section, links);
    }

    return Array.from(groups, ([section, links]) => ({
        section,
        links,
        slug: section.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    }));
});

function isActive(path: string) {
    if (path === '/admin') {
        return props.activePath === '/admin';
    }
    return props.activePath.startsWith(path);
}
</script>

<style scoped>
nav::-webkit-scrollbar {
    width: 4px;
}

nav::-webkit-scrollbar-track {
    background: transparent;
}

nav::-webkit-scrollbar-thumb {
    background: var(--md-outline-variant);
    border-radius: 2px;
}

nav::-webkit-scrollbar-thumb:hover {
    background: var(--md-outline);
}
</style>
