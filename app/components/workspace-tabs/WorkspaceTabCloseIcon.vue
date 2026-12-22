<template>
    <UIcon :name="closeIcon" />
</template>

<script setup lang="ts">
import { useIcon } from '~/composables/useIcon';

const closeIcon = useIcon('shell.tab.close');
</script>
