<script setup lang="ts">
/** In the account menu of chats kept on this Mac: signing in, or the way back to the server in use. */
import { useRouter } from 'vue-router';
import { useIcon } from '~/composables/useIcon';
import { screenRoute } from './shell';
import { useServer } from './useServer';

defineProps<{ primary?: boolean }>();
const router = useRouter();
const icon = useIcon('sidebar.user');
const server = useServer();
const { status, host, inUse } = server;
const go = () => inUse.value ? server.open() : router.push(screenRoute('sign-in'));
</script>

<template>
    <!-- Looks like the items below it, which pass it their look. Its place is kept until the app has answered. -->
    <UButton :color="primary ? 'primary' : 'neutral'" :variant="primary ? 'solid' : 'ghost'" :block="!primary" data-desktop-account :class="{ invisible: !status }" @click="go">
        <UIcon v-if="!primary" :name="icon" class="mr-1.5" />
        <span class="truncate">{{ inUse ? host : primary ? 'Sign in to OR3' : 'Sign in' }}</span>
    </UButton>
</template>
