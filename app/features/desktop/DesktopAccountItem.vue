<script setup lang="ts">
/** In the account menu of chats kept on this Mac: signing in, or the way back to the server in use. */
import { useRouter } from 'vue-router';
import { useIcon } from '~/composables/useIcon';
import { SCREEN_HASH, SCREEN_PATH } from './shell';
import { useServer } from './useServer';

const router = useRouter();
const icon = useIcon('sidebar.user');
const server = useServer();
const { status, host, inUse } = server;
const go = () => inUse.value ? server.open() : router.push({ path: SCREEN_PATH, hash: SCREEN_HASH + 'sign-in' });
</script>

<template>
    <!-- Its place is kept until the app has answered. -->
    <UButton color="neutral" variant="ghost" block data-desktop-account :class="{ invisible: !status }" @click="go">
        <UIcon :name="icon" class="mr-1.5" />
        <span class="truncate">{{ inUse ? host : 'Sign in' }}</span>
    </UButton>
</template>
