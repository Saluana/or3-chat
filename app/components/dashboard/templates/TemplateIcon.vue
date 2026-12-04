<script setup lang="ts">
defineOptions({ inheritAttrs: false });
defineProps<{ value?: string; fallback?: string; initial?: string }>();
</script>

<template>
  <img
    v-if="value?.startsWith('data:') || value?.startsWith('/api/workspace-templates/public/')"
    :src="value"
    alt=""
    class="size-full object-cover"
  />
  <UIcon
    v-else-if="value || fallback"
    :name="(value || fallback)!"
    v-bind="$attrs"
    aria-hidden="true"
  />
  <span v-else>{{ initial }}</span>
</template>
