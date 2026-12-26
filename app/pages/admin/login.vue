<template>
    <div class="min-h-screen w-full overflow-x-hidden flex items-center justify-center bg-[var(--md-surface)] px-4! py-8! sm:py-12!">
        <div class="w-full min-w-0 max-w-md">
            <!-- Login Card -->
            <div class="w-full min-w-0 max-w-[calc(100vw-2rem)] rounded-[var(--md-sys-shape-corner-large,16px)] border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)] shadow-[var(--md-elevation-3)] overflow-hidden">
                <!-- Header Section with subtle gradient -->
                <div class="bg-[var(--md-primary-container)]/30 p-4! text-center sm:p-8!">
                    <div class="inline-flex items-center justify-center w-16 h-16 rounded-full bg-[var(--md-primary)] mb-4">
                        <UIcon :name="shieldIcon" class="w-8 h-8 text-[var(--md-on-primary)]" />
                    </div>
                    <h1 class="text-2xl font-semibold text-[var(--md-on-surface)]">{{ pluginDevLogin ? 'Plugin development sign-in' : 'Admin Login' }}</h1>
                    <p class="text-sm text-[var(--md-on-surface-variant)] mt-1">
                        {{ pluginDevLogin ? 'Sign in to develop your plugin in Chat' : 'Sign in to access the admin dashboard' }}
                    </p>
                </div>

                <!-- Form Section -->
                <div class="min-w-0 p-4! sm:p-8!">
                    <form ref="loginForm" @submit.prevent="handleLogin" class="flex flex-col gap-5!">
                        <!-- Username Field -->
                        <div v-if="!pluginDevLogin" class="flex flex-col gap-2!">
                            <label for="admin-username" class="block text-sm font-medium text-[var(--md-on-surface)]">
                                Username
                            </label>
                            <UInput
                                v-model="username"
                                id="admin-username"
                                name="username"
                                autocomplete="username"
                                type="text"
                                placeholder="Enter username"
                                :icon="userIcon"
                                size="lg"
                                class="w-full"
                                required
                                :disabled="isLoading"
                            />
                        </div>

                        <!-- Password Field -->
                        <div class="flex flex-col gap-2!">
                            <label for="admin-password" class="block text-sm font-medium text-[var(--md-on-surface)]">
                                {{ pluginDevLogin ? 'Local sign-in password' : 'Password' }}
                            </label>
                            <UInput
                                v-model="password"
                                id="admin-password"
                                name="password"
                                autocomplete="current-password"
                                type="password"
                                placeholder="Enter password"
                                :icon="lockIcon"
                                size="lg"
                                class="w-full"
                                required
                                :disabled="isLoading"
                            />
                        </div>

                        <!-- Submit Button -->
                        <UButton
                            type="submit"
                            block
                            size="lg"
                            color="primary"
                            :loading="isLoading"
                            :disabled="isLoading"
                            class="mt-2!"
                        >
                            <UIcon :name="loginIcon" class="w-5 h-5 mr-2" />
                            Sign In
                        </UButton>

                        <!-- Error Alert -->
                        <Transition
                            enter-active-class="transition-[opacity,translate] duration-200 ease-out"
                            enter-from-class="opacity-0 -translate-y-2"
                            enter-to-class="opacity-100 translate-y-0"
                            leave-active-class="transition-[opacity,translate] duration-200 ease-out"
                            leave-from-class="opacity-100 translate-y-0"
                            leave-to-class="opacity-0 -translate-y-2"
                        >
                            <UAlert
                                v-if="error"
                                role="alert"
                                color="error"
                                variant="soft"
                                :title="error"
                                :icon="warningIcon"
                                class="mt-4!"
                            />
                        </Transition>
                    </form>
                </div>
            </div>

            <!-- Back to App Link -->
            <div class="mt-6! text-center">
                <NuxtLink
                    to="/"
                    class="text-sm text-[var(--md-on-surface-variant)] hover:text-[var(--md-primary)] transition-colors inline-flex items-center gap-1"
                >
                    <UIcon :name="arrowLeftIcon" class="w-4 h-4" />
                    Back to application
                </NuxtLink>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
definePageMeta({
    layout: false,
});

type AdminSessionKind = 'super_admin' | 'workspace_admin';

function resolveAdminLanding(kind: AdminSessionKind): string {
    return kind === 'super_admin' ? '/admin' : '/admin/plugins';
}

const router = useRouter();
const pluginDevLogin = computed(() => useRuntimeConfig().public.pluginDevelopment === true);
const toast = useToast();
const { getMessage } = useApiError();

// Icon tokens
const shieldIcon = useIcon('ui.shield');
const userIcon = useIcon('sidebar.user');
const lockIcon = useIcon('ui.lock');
const loginIcon = useIcon('ui.login');
const warningIcon = useIcon('ui.warning');
const arrowLeftIcon = useIcon('ui.arrow.left');

const username = ref(pluginDevLogin.value ? 'plugin-dev' : '');
const password = ref('');
const loginForm = ref<HTMLFormElement | null>(null);
const isLoading = ref(false);
const error = ref<string | null>(null);

onMounted(async () => {
    try {
        const session = await $fetch<{ authenticated: boolean; kind: AdminSessionKind }, '/api/admin/auth/session'>(
            '/api/admin/auth/session',
            {
                credentials: 'include',
                cache: 'no-store',
            }
        );

        // Workspace admins intentionally stay on this page so they can enter
        // the separate super-admin credentials for deployment-wide tasks.
        // This mirrors the server admin gate's elevation behavior.
        const appSession = pluginDevLogin.value
            ? await $fetch<{ session?: { workspace?: { id?: string } } | null }, '/api/auth/session'>('/api/auth/session', { credentials: 'include' }).catch(() => null)
            : null;
        if (session.authenticated && session.kind === 'super_admin' &&
            (!pluginDevLogin.value || appSession?.session?.workspace?.id)) {
            await router.replace(pluginDevLogin.value ? '/chat' : resolveAdminLanding(session.kind));
        }
    } catch {
        // No active admin session; stay on the login page.
    }
});

async function handleLogin() {
    // Browser/password-manager autofill can update the native inputs without
    // emitting an input event, leaving Vue's v-model refs stale. Read the
    // submitted values from the form so autofilled credentials still work.
    const formUsername = loginForm.value?.elements.namedItem('username');
    const formPassword = loginForm.value?.elements.namedItem('password');
    if (formUsername instanceof HTMLInputElement) username.value = formUsername.value;
    if (formPassword instanceof HTMLInputElement) password.value = formPassword.value;

    if (!username.value || !password.value) return;

    isLoading.value = true;
    error.value = null;

    try {
        if (pluginDevLogin.value) {
            await $fetch<void, '/api/basic-auth/sign-in'>('/api/basic-auth/sign-in', {
                method: 'POST', credentials: 'include',
                body: { email: 'plugin-dev@example.test', password: password.value },
            });
        }
        await $fetch<void, '/api/admin/auth/login'>('/api/admin/auth/login', {
            method: 'POST',
            body: {
                username: username.value,
                password: password.value,
            },
        });

        if (pluginDevLogin.value) {
            window.location.assign('/chat');
            return;
        }
        toast.add({
            title: 'Login successful',
            description: 'Redirecting to admin dashboard…',
            color: 'success',
        });

        await router.push('/admin');
    } catch (err: unknown) {
        error.value = getMessage(err, 'Login failed', { source: 'admin', operation: 'login' });
    } finally {
        isLoading.value = false;
    }
}
</script>
