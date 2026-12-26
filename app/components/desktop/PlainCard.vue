<template>
    <!-- One sentence in the middle of an otherwise empty page, for the steps between the Mac app and the browser. -->
    <main
        class="min-h-[100dvh] flex items-center justify-center bg-[var(--md-surface)] text-[var(--md-on-surface)] px-4! py-10!"
    >
        <section
            class="w-full max-w-sm flex flex-col items-center gap-4! text-center p-6! sm:p-8! rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)]"
            :aria-busy="busy"
        >
            <UIcon :name="icon" class="size-7 text-[var(--md-primary)]" :class="{ 'animate-spin motion-reduce:animate-none': busy }" aria-hidden="true" />
            <slot />
        </section>
    </main>
</template>

<script setup lang="ts">
defineProps<{ icon: string; busy?: boolean }>();
</script>
