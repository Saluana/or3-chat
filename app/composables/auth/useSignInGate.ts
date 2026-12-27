/**
 * Sign-in gate for deployments that require an account to chat.
 *
 * Static/local builds (SSR auth off) and guest-enabled deployments never
 * require sign-in, so callers keep their existing OpenRouter-key behavior.
 */
import { computed, watch } from 'vue';
import { useRuntimeConfig, useToast } from '#imports';
import { useLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { isMobile } from '~/state/global';
import { resolveAuthUiAdapter } from '~/core/auth-ui/registry';
import { findThisMac } from '../../../packages/agent-link/src/providers/this-mac/device';
import { useOverlay } from '@nuxt/ui/composables/useOverlay';

export const SIGN_IN_PROMPT = 'Sign in to start chatting';
export const INVITE_PROMPT = "You're invited";

let invitePrompted = false;

export function useSignInGate() {
    const config = useRuntimeConfig();
    // Resolve while setup is active; send handlers can run after it ends.
    const toast = useToast();
    const overlay = useOverlay();
    const data = useLocalWorkspaceSession();

    // Stays false until the session payload has loaded, so a slow fetch never
    // tells a signed-in user to sign in.
    const signInRequired = computed(
        () =>
            config.public.ssrAuthEnabled === true &&
            config.public.guestAccessEnabled !== true &&
            data.value !== null &&
            data.value.session?.authenticated !== true
    );

    // Invite links (`/?invite=`) open registration from the account control.
    // On mobile that control is inside More, so say where to find it once.
    if (import.meta.client) {
        // The layout flag settles after mount, possibly after the session loads.
        watch([signInRequired, isMobile], ([required, mobile]) => {
            if (!required || invitePrompted || !mobile) return;
            if (!new URLSearchParams(window.location.search).get('invite')?.trim()) return;
            invitePrompted = true;
            toast.add({
                id: 'invite-sign-in',
                title: INVITE_PROMPT,
                description: 'Open the menu, tap More, then Login to create your account.',
                color: 'primary',
                duration: 10000,
            });
        }, { immediate: true });
    }

    function promptSignIn(): void {
        // The Mac app signs in through the normal browser, where Google and passkeys work.
        const mac = findThisMac(window);
        if (mac?.signIn) return mac.signIn();
        const adapter = resolveAuthUiAdapter(String(config.public.authProvider));
        if (adapter?.openSignIn) {
            adapter.openSignIn();
        } else if (adapter?.signInComponent) {
            const dialog = overlay.create(adapter.signInComponent, {
                props: { modalOnly: true },
                destroyOnClose: true,
            });
            void dialog.open();
        }
    }

    return { signInRequired, promptSignIn };
}
