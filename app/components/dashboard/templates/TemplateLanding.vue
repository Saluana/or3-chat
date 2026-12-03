<script setup lang="ts">
import { categoryIcons, type PublicTemplatePage } from '~~/shared/workspace-templates/schema';
defineProps<{ page: PublicTemplatePage; preview?: boolean }>();
defineEmits<{ use: []; signIn: [] }>();
</script>
<template>
    <article class="mx-auto w-full max-w-2xl overflow-hidden bg-default text-default">
        <header class="p-4"><img src="/logos/logo-svg.svg" alt="or3.chat" class="h-6 w-auto" /></header>
        <div
            class="relative flex min-h-40 items-end bg-primary text-inverted"
            :style="!page.cover && page.accent ? { backgroundColor: page.accent } : undefined"
            :class="page.cover ? 'aspect-[2/1]' : ''"
        >
            <img
                v-if="page.cover"
                :src="page.cover"
                alt=""
                class="absolute inset-0 h-full w-full object-cover"
            />
            <div
                class="relative w-full p-5"
                :class="
                    page.cover || page.accent ? 'bg-linear-to-t from-black/80 to-transparent text-white' : ''
                "
            >
                <h1 class="text-3xl font-bold">{{ page.title }}</h1>
                <p v-if="page.byline">by {{ page.byline }}</p>
            </div>
        </div>
        <div class="space-y-4 p-5">
            <h2 class="text-xl font-semibold">{{ page.headline }}</h2>
            <p v-if="page.intro" class="whitespace-pre-line">{{ page.intro }}</p>
            <ul class="divide-y divide-default">
                <li v-for="(feature, i) in page.features" :key="i" class="py-3">
                    <span class="flex gap-3 items-center"
                        ><span
                            class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-elevated text-primary"
                            ><UIcon :name="categoryIcons[feature.category]" class="size-5"
                        /></span>
                        <span
                            ><strong>{{ feature.title }}</strong
                            ><span class="supporting-text block">{{ feature.description }}</span></span
                        ></span
                    >
                </li>
            </ul>
            <slot
                ><UButton block :disabled="preview" @click="$emit('use')">Use this workspace</UButton>
                <UButton block variant="outline" :disabled="preview" @click="$emit('signIn')"
                    >Sign in</UButton
                ></slot
            >
        </div>
    </article>
</template>
