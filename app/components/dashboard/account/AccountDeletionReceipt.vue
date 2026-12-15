<template>
    <main class="fixed inset-0 z-[9999] overflow-y-auto bg-default text-highlighted">
        <div class="flex min-h-full items-center justify-center px-5 py-10">
            <section v-if="accepted" class="w-full min-w-0 max-w-md" aria-labelledby="closure-title">
                <div class="mb-5 flex items-center gap-2 text-sm font-medium">
                    <span class="grid size-8 place-items-center rounded-full bg-primary/10 text-primary">
                        <AppIcon icon-token="ui.check" class="size-5" aria-hidden="true" />
                    </span>
                    OR3 Cloud
                </div>
                <h1 id="closure-title" ref="title" tabindex="-1" class="text-2xl font-semibold tracking-tight outline-none">
                    Account deletion accepted
                </h1>
                <p class="mt-2 text-sm leading-relaxed text-muted">
                    You’re signed out. Cloud data removal is still being processed.
                </p>
                <p v-if="accepted.sharedReview" class="mt-2 text-sm leading-relaxed text-muted">
                    Shared workspaces are protected pending an ownership review.
                </p>
                <div class="my-6 border-y border-default py-5">
                    <div class="flex flex-wrap items-baseline justify-between gap-1">
                        <h2 class="text-sm font-medium">Receipt number</h2>
                        <time class="text-xs text-muted" :datetime="issued.toISOString()">{{ dateLabel }}</time>
                    </div>
                    <code id="account-deletion-receipt" class="my-2 block max-w-full select-all whitespace-normal break-all font-mono text-sm">{{ accepted.receipt }}</code>
                    <p class="text-xs leading-relaxed text-muted">Keep this number for support. You can use it without signing in.</p>
                </div>
                <div class="flex flex-wrap items-center justify-between gap-3">
                    <a :href="download" download="or3-deletion-receipt.txt"
                        class="inline-flex min-h-10 items-center gap-2 text-sm font-medium underline-offset-4 hover:underline">
                        <AppIcon icon-token="ui.download" class="size-4" aria-hidden="true" />
                        Save receipt
                    </a>
                    <UButton type="button" class="min-h-10 justify-center px-6" @click="finish">Done</UButton>
                </div>
            </section>
        </div>
    </main>
</template>
<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import AppIcon from '~/components/ui/AppIcon.vue';
import { rememberAccountReceipt, useAccountReceipt } from '~/utils/account-deletion-receipt';

const accepted = useAccountReceipt();
const title = ref<HTMLElement>();
const issued = computed(() => new Date(accepted.value?.acceptedAt ?? 0));
const dateLabel = computed(() => issued.value.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
onMounted(() => title.value?.focus());
const download = computed(() => {
    const value = accepted.value;
    if (!value) return '';
    const text = [
        'OR3 account deletion accepted', value.receipt, new Date(value.acceptedAt).toISOString(),
        'This reference confirms acceptance. Data removal is still being processed.',
        ...(value.sharedReview ? ['Shared workspaces are protected pending review.'] : []),
    ].join('\n');
    return 'data:text/plain;charset=utf-8,' + encodeURIComponent(text);
});

function finish() {
    rememberAccountReceipt(null);
    window.location.replace('/welcome');
}
</script>
