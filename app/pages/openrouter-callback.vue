<template>
    <main
        class="min-h-[100dvh] flex items-center justify-center bg-[var(--md-surface)] text-[var(--md-on-surface)] px-4! py-10!"
        data-page="openrouter-callback"
    >
        <UCard
            class="w-full max-w-md"
            :ui="{ body: 'p-6! sm:p-8!' }"
            :aria-busy="loading"
        >
            <div
                class="mb-5! flex size-12 items-center justify-center rounded-[var(--md-border-radius)] bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]"
                :class="{ 'or3-loading-delay': loading }"
                aria-hidden="true"
            >
                <UIcon
                    :name="
                        errorMessage
                            ? warningIcon
                            : ready
                              ? checkIcon
                              : loadingIcon
                    "
                    class="size-6"
                    :class="{ 'animate-spin': loading }"
                />
            </div>
            <div aria-live="polite" aria-atomic="true">
                <h1 class="text-xl font-semibold leading-7">{{ title }}</h1>
                <p
                    class="mt-3! text-sm leading-6 text-[var(--md-on-surface-variant)]"
                >
                    {{ subtitle }}
                </p>
            </div>
            <div v-if="!loading" class="mt-6! flex flex-col gap-3">
                <UButton
                    v-if="ready && !errorMessage"
                    block
                    size="touch"
                    @click="goHome"
                >
                    Continue
                </UButton>
                <UButton
                    v-if="errorMessage && retryAction"
                    block
                    size="touch"
                    class="gap-2"
                    :icon="retryIcon"
                    @click="retryAction === 'status' ? checkConnection() : startAgain()"
                >
                    {{ retryAction === 'status' ? 'Check again' : 'Try again' }}
                </UButton>
                <UButton
                    v-if="errorMessage"
                    block
                    size="touch"
                    color="neutral"
                    variant="outline"
                    @click="goHome"
                >
                    Back to OR3
                </UButton>
            </div>
        </UCard>
    </main>
</template>

<script setup lang="ts">
import { useToast } from '#imports';
import { watch } from 'vue';
import { getCachedSessionContext, refreshCachedSessionContext } from '~/composables/auth/useSessionContext';
import { reportError, err } from '~/utils/errors';
import { exchangeOpenRouterCode } from '~/core/auth/openrouter-auth';
import { finishRemoteOpenRouter, persistUserApiKey, refreshOpenRouterConnection, useUserApiKey } from '~/core/auth/useUserApiKey';
import { useOpenRouterAuth } from '~/core/auth/useOpenrouter';
import {
    clearOpenRouterPkceAttempt,
    consumeOpenRouterPkceAttempt,
    isCurrentOpenRouterPkceAttempt,
    readOpenRouterPkceAttempt,
} from '~/core/auth/openrouter-pkce';

const toast = useToast();
const route = useRoute();
const router = useRouter();
const { startLogin, isLoggingIn } = useOpenRouterAuth();
const warningIcon = useIcon('ui.warning');
const checkIcon = useIcon('ui.check');
const loadingIcon = useIcon('ui.loading');
const retryIcon = useIcon('ui.refresh');

const loading = ref(true);
const ready = ref(false);
const redirecting = ref(false);
const errorMessage = ref('');
const remote = useRuntimeConfig().public.authProvider === 'mac-remote';
const account = useRuntimeConfig().public.ssrAuthEnabled === true ? useUserApiKey() : null;
let expectedOwner: string | undefined;
let disposed = false;
const retryAction = ref<'login' | 'status' | null>('login');
// A confirmed CSP violation is distinct from an unclassified network failure.
const cspViolation = ref(false);

/**
 * Only an enforced connection directive that blocked an OpenRouter origin
 * indicates the exchange could not reach OpenRouter. Any other violation (for
 * example an unrelated image or style directive) is not evidence of that.
 */
function onSecurityPolicyViolation(event: SecurityPolicyViolationEvent) {
    const directive = event.effectiveDirective || event.violatedDirective || '';
    const connectionDirective = directive === 'connect-src' || directive === 'default-src';
    const blocked = event.blockedURI || '';
    let blockedOpenRouter = false;
    try {
        blockedOpenRouter = new URL(blocked).origin === 'https://openrouter.ai';
    } catch {
        blockedOpenRouter = blocked.includes('openrouter.ai');
    }
    if (connectionDirective && blockedOpenRouter) cspViolation.value = true;
}

/** Discards the used authorization attempt and starts a fresh PKCE flow. */
async function startAgain() {
    clearOpenRouterPkceAttempt();
    errorMessage.value = '';
    cspViolation.value = false;
    ready.value = false;
    loading.value = true;
    try {
        await startLogin();
        if (!isLoggingIn.value) throw new Error('Connection could not start');
    } catch (e: any) {
        loading.value = false;
        ready.value = true;
        errorMessage.value =
            'Could not start the connection again. Return home and retry from the chat screen.';
    }
}
const title = computed(() => {
    if (errorMessage.value) {
        return retryAction.value === 'login'
            ? 'OpenRouter connection not completed'
            : 'Check your OpenRouter connection';
    }
    return ready.value ? 'Login complete' : 'Completing login…';
});
const subtitle = computed(() => {
    if (errorMessage.value) return errorMessage.value;
    if (ready.value && !redirecting.value)
        return 'If this page doesn’t redirect automatically, tap Continue.';
    return 'Please wait while we finish setup.';
});

function log(...args: any[]) {
    try {
        if (import.meta.dev) {
            // eslint-disable-next-line no-console
            console.debug('[openrouter-callback]', ...args);
        }
    } catch (e) {
        // intentionally ignored: debug logging failure (dev-only)
    }
}

async function goHome() {
    redirecting.value = true;
    log("goHome() invoked. Trying router.replace('/').");
    try {
        const failure = await router.replace('/');
        if (failure) redirecting.value = false;
        return;
    } catch (e: any) {
        // intentionally ignored: navigation fallback
    }
    try {
        // Fallback to full document navigation
        log("Attempting window.location.replace('/')");
        window.location.replace('/');
    } catch (e: any) {
        // intentionally ignored: navigation fallback
    }
    redirecting.value = false;
}

function sessionOwner() {
    const session = getCachedSessionContext();
    if (session?.authenticated && session.user?.id) return JSON.stringify([session.provider, session.user.id]);
}

function confirmed() {
    return expectedOwner && sessionOwner() === expectedOwner && account?.connected.value;
}

async function finishConnection() {
    if (disposed || ready.value) return;
    errorMessage.value = '';
    ready.value = true;
    await goHome();
}

// The server already handled the exchange. A failed status read or navigation
// must never ask the user to authorize again or replay the code.
async function checkConnection() {
    const rechecking = retryAction.value === 'status';
    loading.value = true;
    errorMessage.value = '';
    retryAction.value = 'status';
    try {
        if (rechecking || !sessionOwner()) await refreshCachedSessionContext();
        const owner = sessionOwner();
        expectedOwner ??= owner;
        if (!owner || owner !== expectedOwner) {
            errorMessage.value = 'Return to OR3 and sign in with the same OR3 account to check your OpenRouter connection.';
            return;
        }
        await refreshOpenRouterConnection();
        if (!confirmed()) throw new Error('Connection unconfirmed');
    } catch {
        errorMessage.value = 'OR3 couldn’t confirm your OpenRouter connection. Check again or return to OR3.';
        return;
    } finally {
        loading.value = false;
    }
    await finishConnection();
}

onMounted(async () => {
    if (account && !remote) {
        const outcome = route.query.connection;
        if (outcome === 'connected') {
            expectedOwner = sessionOwner();
            // A later online/visibility refresh can recover a failed check.
            // Ignore the cached key and all results from other accounts.
            watch(account.statusRevision, () => {
                if (!loading.value && errorMessage.value && confirmed()) void finishConnection();
            });
            return checkConnection();
        }
        loading.value = false;
        if (outcome === 'incomplete') {
            errorMessage.value = 'No key was saved. Start the connection again.';
        } else if (outcome === 'failed') {
            errorMessage.value = 'The connection could not be saved. Start the connection again or contact the administrator.';
        } else {
            retryAction.value = null;
            errorMessage.value = 'This connection attempt could not be verified. Return to OR3 to check your connection.';
        }
        return;
    }
    document.addEventListener('securitypolicyviolation', onSecurityPolicyViolation);
    const pkce = readOpenRouterPkceAttempt();
    const hasQuery = route.query.code !== undefined || route.query.state !== undefined;
    const code = hasQuery ? typeof route.query.code === 'string' ? route.query.code : '' : pkce?.callback?.code ?? '';
    const state = hasQuery ? typeof route.query.state === 'string' ? route.query.state : '' : pkce?.callback?.state;
    const verifier = pkce?.verifier ?? '';
    const savedState = pkce?.state ?? '';
    const codeMethod = pkce?.method ?? 'S256';
    log('query params present:', {
        code: Boolean(code),
        state: Boolean(state),
    });
    log('session present:', {
        verifier: Boolean(verifier),
        savedState: Boolean(savedState),
        codeMethod,
    });

    if (!code || !verifier) {
        const missing = !code ? 'code' : 'verifier';
        reportError(
            err('ERR_AUTH', `Missing ${missing}`, {
                severity: 'warn',
                tags: { domain: 'auth', page: 'openrouter-callback', missing },
            }),
            { toast: true }
        );
        loading.value = false;
        ready.value = true;
        errorMessage.value =
            missing === 'code'
                ? 'OpenRouter did not return an authorization code. Start the connection again.'
                : 'This connection was started in a different browser or address. Start it again from this address.';
        return;
    }
    if (!savedState || state !== savedState) {
        reportError(
            err('ERR_AUTH', 'State mismatch (possible CSRF)', {
                severity: 'error',
                tags: { domain: 'auth', page: 'openrouter-callback' },
            }),
            { toast: true }
        );
        loading.value = false;
        ready.value = true;
        errorMessage.value = 'This connection attempt could not be verified. Try again to start a fresh connection.';
        return;
    }

    if (remote && (!pkce?.remote || pkce.remote.owner !== sessionOwner() || pkce.remote.expires <= Date.now()
        || codeMethod !== 'S256' || !isCurrentOpenRouterPkceAttempt(pkce))) {
        loading.value = false;
        errorMessage.value = 'Start again from the same Mac workspace and account.';
        return;
    }
    if (!pkce || !consumeOpenRouterPkceAttempt(pkce)) {
        loading.value = false;
        ready.value = true;
        errorMessage.value = 'This connection attempt is unavailable or was already used. Try again to start a fresh connection.';
        return;
    }

    if (remote && pkce.remote) {
        expectedOwner = pkce.remote.owner;
        try {
            await finishRemoteOpenRouter(expectedOwner, code, verifier);
        } catch {
            errorMessage.value = 'Couldn’t confirm the connection. Check that the Mac is online and running the latest OR3 app.';
            return;
        } finally {
            clearOpenRouterPkceAttempt(savedState);
            loading.value = false;
        }
        await finishConnection();
        return;
    }

    let attempt = 0;
    const doExchange = async (): Promise<boolean> => {
        attempt++;
        const result = await exchangeOpenRouterCode({
            code: String(code),
            verifier,
            codeMethod,
            attempt,
        });
        if (!isCurrentOpenRouterPkceAttempt(pkce)) {
            loading.value = false;
            ready.value = true;
            errorMessage.value = 'A newer connection attempt has started. Complete that connection or try again.';
            return false;
        }
        if (!result.ok) {
            // One UI layer, one error. The used authorization code is never
            // replayed automatically; the user explicitly starts a fresh flow.
            if (result.reason === 'no-key') {
                errorMessage.value = 'No key was returned. Start the connection again.';
            } else if (cspViolation.value) {
                errorMessage.value =
                    'This site could not connect to OpenRouter. Ask your administrator to check the connection settings.';
            } else {
                errorMessage.value = 'The connection could not be completed. Start the connection again.';
            }
            reportError(
                err(cspViolation.value ? 'ERR_AUTH' : result.errorCode || 'ERR_NETWORK', 'Auth code exchange failed', {
                    severity: 'error',
                    tags: {
                        domain: 'auth',
                        page: 'openrouter-callback',
                        status: result.status,
                        attempt,
                        csp: cspViolation.value,
                    },
                    retryable: false,
                }),
                { toast: true }
            );
            clearOpenRouterPkceAttempt(pkce.state);
            loading.value = false;
            ready.value = true;
            return false;
        }
        const userKey = result.userKey;
        log('persisting key via persistUserApiKey (length)', String(userKey).length);
        try {
            await persistUserApiKey(userKey);
        } catch (e: any) {
            loading.value = false;
            ready.value = true;
            errorMessage.value = 'OpenRouter returned a key in an unexpected format. Start the connection again.';
            reportError(
                err('ERR_AUTH', 'Auth code exchange returned an invalid key', {
                    severity: 'error',
                    tags: { domain: 'auth', page: 'openrouter-callback', status: result.status },
                    retryable: false,
                }),
                { toast: true }
            );
            clearOpenRouterPkceAttempt(pkce.state);
            return false;
        }
        log('clearing session markers (verifier/state/method)');
        clearOpenRouterPkceAttempt(pkce.state);
        // Allow event loop to process storage events in other tabs/components
        await new Promise((r) => setTimeout(r, 10));
        loading.value = false;
        ready.value = true;
        toast.add({
            title: 'OpenRouter connected',
            description: 'Your API key was saved. You can start chatting now.',
            color: 'primary',
            duration: 4000,
        });
        log('ready to redirect');
        setTimeout(() => {
            void goHome();
        }, 50);
        return true;
    };
    const success = await doExchange();
    if (!success) return;
    loading.value = false;
    ready.value = true;
    // Safety: if nothing happened within 4s (no ready), force a hard reload to bust SW fallback
    setTimeout(() => {
        if (!ready.value && !errorMessage.value) {
            try {
                log('safety reload firing');
                window.location.reload();
            } catch (e) {
                // intentionally ignored: safety reload failure
            }
        }
    }, 4000);
});

onBeforeUnmount(() => {
    disposed = true;
    document.removeEventListener('securitypolicyviolation', onSecurityPolicyViolation);
});
</script>
