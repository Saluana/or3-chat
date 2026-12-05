<script setup lang="ts">
const props = defineProps<{ url: string; title: string; pageTitle: string; cover: boolean }>();
const open = defineModel<boolean>('open', { required: true });
const toast = useToast();

const links = computed(() => {
    if (!props.url) return [];
    const url = new URL(props.url);
    const slug = url.pathname.split('/').at(-1);
    const image = props.cover ? '/api/workspace-templates/public/' + slug + '/cover' : '/logos/app-icon-512.png';
    const pinterest = new URLSearchParams({
        url: url.href,
        description: props.pageTitle,
        media: new URL(image, url).href,
    });
    return [
        { label: 'Facebook', icon: 'simple-icons:facebook', href: 'https://www.facebook.com/sharer/sharer.php?' + new URLSearchParams({ u: url.href }) },
        { label: 'X', icon: 'simple-icons:x', href: 'https://x.com/intent/tweet?' + new URLSearchParams({ url: url.href, text: props.pageTitle }) },
        { label: 'Pinterest', icon: 'simple-icons:pinterest', href: 'https://www.pinterest.com/pin/create/button/?' + pinterest },
        { label: 'LinkedIn', icon: 'simple-icons:linkedin', href: 'https://www.linkedin.com/sharing/share-offsite/?' + new URLSearchParams({ url: url.href }) },
    ];
});

const copied = ref(false);
watch(open, () => { copied.value = false; });
async function copyLink() {
    try {
        await navigator.clipboard.writeText(props.url);
        copied.value = true;
    } catch {
        toast.add({ title: 'Couldn’t copy the link', description: 'Select and copy the address manually.', color: 'error' });
    }
}
</script>

<template>
    <UModal
        v-model:open="open"
        :title="title"
        scrollable
        :ui="{
            overlay: 'max-sm:items-end max-sm:p-0',
            content: 'sm:max-w-[26rem] max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-2xl',
            header: 'border-0 pb-2 max-sm:pt-7',
            body: 'flex flex-col gap-3 pt-2 max-sm:pb-[max(1.25rem,env(safe-area-inset-bottom))]',
        }"
    >
        <template #title>
            <span aria-hidden="true" class="absolute inset-x-0 top-2 mx-auto h-1 w-8 rounded-full bg-accented sm:hidden" />
            {{ title }}
        </template>
        <template #body>
            <UFieldGroup class="flex w-full min-w-0">
                <UInput
                    :model-value="url.replace(/^https?:\/\//, '')"
                    aria-label="Public template link"
                    icon="i-lucide-link"
                    readonly
                    class="min-w-0 flex-1"
                    @focus="(event: FocusEvent) => (event.target as HTMLInputElement).select()"
                />
                <UButton type="button" class="shrink-0" @click="copyLink">{{ copied ? 'Copied' : 'Copy link' }}</UButton>
            </UFieldGroup>
            <span class="sr-only" role="status">{{ copied ? 'Link copied' : '' }}</span>
            <div class="grid grid-cols-4 gap-1" role="group" aria-label="Share on social media">
                <UButton
                    v-for="link in links"
                    :key="link.label"
                    :to="link.href"
                    target="_blank"
                    rel="noopener noreferrer"
                    color="neutral"
                    variant="ghost"
                    size="sm"
                    class="template-social-link flex min-w-0 flex-col gap-1.5 px-0 py-2"
                >
                    <span class="grid size-8 shrink-0 place-items-center rounded-full bg-elevated">
                        <UIcon :name="link.icon" class="size-4" aria-hidden="true" />
                    </span>
                    {{ link.label }}
                </UButton>
            </div>
        </template>
    </UModal>
</template>

<style scoped>
.template-social-link {
    height: auto !important;
    min-height: 44px;
}
</style>
