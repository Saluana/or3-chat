import { nextTick, shallowRef, watch, type Ref } from 'vue';

/** An action the visitor chose before the provider's sign-in form mounted. */
export type BasicAuthPendingAction = 'continue' | 'sign-in';

/** The sign-in form control that had keyboard focus. */
export type BasicAuthFocusTarget = 'email' | BasicAuthPendingAction;

/** What the server-rendered sign-in form passes to the provider's form. */
export type BasicAuthHandoff = {
    email: string;
    focus: BasicAuthFocusTarget | null;
    pendingAction: BasicAuthPendingAction | null;
};

/** What the server-rendered sign-in form exposes to the page. */
export type BasicAuthSsrFormApi = {
    /** True while the visitor is in the form and has not acted yet. */
    held: boolean;
    snapshot(): BasicAuthHandoff;
};

const CONTROL_SELECTORS: Record<BasicAuthFocusTarget, string> = {
    email: 'input[name="email"], input[type="email"]',
    // The provider's primary action is its form's submit button.
    continue: 'button[type="submit"]',
    'sign-in': '.lock-page-sign-in',
};

/**
 * Continue in the provider's freshly mounted sign-in form where the visitor
 * left the server-rendered one: restore the typed address (through an input
 * event, so the form's model sees it) and focus, then replay a queued action
 * through the provider's own control, so its validation and dialogs apply.
 */
export function applyBasicAuthHandoff(host: ParentNode | null | undefined, handoff: BasicAuthHandoff | null | undefined): void {
    if (!host || !handoff) return;
    const control = <T extends Element>(target: BasicAuthFocusTarget) => host.querySelector<T>(CONTROL_SELECTORS[target]);
    // Focus first: the caret then lands after the restored address, and a
    // dialog opened by the action returns focus here when it closes.
    if (handoff.focus) control<HTMLElement>(handoff.focus)?.focus({ preventScroll: true });
    const input = control<HTMLInputElement>('email');
    if (input && handoff.email && input.value !== handoff.email) {
        input.value = handoff.email;
        input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (handoff.pendingAction) control<HTMLElement>(handoff.pendingAction)?.click();
}

/**
 * Decide when the page swaps the server-rendered form for the provider's, and
 * carry the visitor's state across exactly once. The swap waits for the app to
 * mount and for the visitor to stop typing in the form (or to act). The form is
 * read before it unmounts and the provider form is driven once it has rendered.
 */
export function useBasicAuthHandoff(options: {
    mounted: Readonly<Ref<boolean>>;
    form: Readonly<Ref<BasicAuthSsrFormApi | null | undefined>>;
    host: Readonly<Ref<ParentNode | null | undefined>>;
}): Readonly<Ref<boolean>> {
    // The form lives in a slot. Letting the slot render directly from
    // mounted/held can clear the template ref before the watcher reads it.
    // Only enable the replacement after we have the actual form's snapshot.
    const ready = shallowRef(false);
    const stop = watch(() => {
        const form = options.form.value;
        return options.mounted.value && form && !form.held ? form : null;
    }, async (form) => {
        if (!form) return;
        stop();
        const handoff = form.snapshot();
        ready.value = true;
        await nextTick();
        applyBasicAuthHandoff(options.host.value, handoff);
    });
    return ready;
}
