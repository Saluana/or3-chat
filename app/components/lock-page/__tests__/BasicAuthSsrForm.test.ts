import { testRuntimeConfig } from '../../../../tests/setup';
import { mount } from '@vue/test-utils';
import { createSSRApp, defineComponent, h, nextTick, reactive, ref } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import BasicAuthSsrForm from '../BasicAuthSsrForm.vue';
import { BASIC_AUTH_EARLY_INTENT_SCRIPT, takeEarlyBasicAuthIntent } from '../basic-auth-early-intent';
import { applyBasicAuthHandoff, type BasicAuthHandoff } from '../basic-auth-handoff';

// Minimal Nuxt UI stand-ins: the form passes its props straight through, and
// the real components put `class` on the root button and `$attrs` on the input.
const UInput = defineComponent({
    inheritAttrs: false,
    props: { modelValue: { type: String, default: undefined }, type: String, placeholder: String },
    emits: ['update:modelValue'],
    setup(props, { attrs, emit, expose }) {
        const inputRef = ref<HTMLInputElement | null>(null);
        expose({ inputRef });
        return () => h('input', {
            ...attrs,
            ref: inputRef,
            type: props.type,
            placeholder: props.placeholder,
            value: props.modelValue,
            onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value),
        });
    },
});
const UButton = defineComponent({
    props: { type: { type: String, default: 'button' } },
    setup: (props, { slots }) => () => h('button', { type: props.type }, [
        h('span', slots.default?.()),
        h('svg', { class: 'trailing-icon' }),
    ]),
});
const UFormField = defineComponent({ setup: (_props, { slots }) => () => h('div', slots.default?.()) });
const stubs = { UInput, UButton, UFormField };

type FormApi = { held: boolean; snapshot(): BasicAuthHandoff };
type EarlyWindow = Window & { __or3LockIntent?: { action: unknown; stop(): void } };
const earlyWindow = () => window as EarlyWindow;

/** Server-render the form, as the welcome page does before any script runs. */
async function serverMarkup(): Promise<string> {
    const app = createSSRApp(BasicAuthSsrForm);
    app.component('UInput', UInput).component('UButton', UButton).component('UFormField', UFormField);
    return renderToString(app);
}

/** Load the server markup with the head script, as the browser does before hydration. */
async function loadServerPage(): Promise<HTMLElement> {
    const container = document.createElement('div');
    container.innerHTML = await serverMarkup();
    document.body.append(container);
    // The same text the server puts in the head.
    new Function(BASIC_AUTH_EARLY_INTENT_SCRIPT)();
    return container;
}

/** Hydrate the server markup in place and expose the form. */
function hydrate(container: HTMLElement) {
    let api: FormApi | null = null;
    const app = createSSRApp({
        render: () => h(BasicAuthSsrForm, { ref: (value: unknown) => { api = value as FormApi | null; } }),
    });
    app.component('UInput', UInput).component('UButton', UButton).component('UFormField', UFormField);
    app.mount(container);
    return { app, form: () => api! };
}

function click(element: Element) {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}

function pressEnter(element: Element, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
    element.dispatchEvent(event);
    return event;
}

const originalPublicConfig = testRuntimeConfig.value.public;
beforeEach(() => {
    testRuntimeConfig.value.public = { ...originalPublicConfig, basicAuthUsernames: true, registrationMode: 'open' };
});

afterEach(() => {
    testRuntimeConfig.value.public = originalPublicConfig;
    takeEarlyBasicAuthIntent();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('before hydration', () => {
    it('records the first tap on Sign in, marks the form busy, and ignores later actions', async () => {
        const page = await loadServerPage();
        // A tap usually lands on the label or icon inside the button.
        click(page.querySelector('.lock-page-sign-in')!);
        click(page.querySelector('.lock-page-continue svg')!);
        pressEnter(page.querySelector('input[data-or3-ssr-email]')!);
        expect(earlyWindow().__or3LockIntent?.action).toBe('sign-in');
        const root = page.querySelector('[data-or3-ssr-auth-form]')!;
        expect(root.getAttribute('data-or3-pending')).toBe('sign-in');
        for (const button of page.querySelectorAll('.lock-page-continue, .lock-page-sign-in')) {
            expect(button.getAttribute('aria-disabled')).toBe('true');
        }
    });

    it('treats Enter in the address field as Continue, but not mid-composition', async () => {
        const page = await loadServerPage();
        const input = page.querySelector<HTMLInputElement>('input[data-or3-ssr-email]')!;
        expect(pressEnter(input, { isComposing: true }).defaultPrevented).toBe(false);
        expect(earlyWindow().__or3LockIntent?.action).toBeNull();
        expect(pressEnter(input).defaultPrevented).toBe(true);
        expect(earlyWindow().__or3LockIntent?.action).toBe('continue');
    });

    it('ignores clicks elsewhere and never keeps the typed address', async () => {
        const page = await loadServerPage();
        const input = page.querySelector<HTMLInputElement>('input[data-or3-ssr-email]')!;
        input.value = 'private@example.com';
        click(page.querySelector('.lock-page-existing')!);
        click(document.body);
        pressEnter(page.querySelector('.lock-page-sign-in')!);
        expect(earlyWindow().__or3LockIntent?.action).toBeNull();
        click(page.querySelector('.lock-page-continue')!);
        expect(JSON.stringify(earlyWindow().__or3LockIntent)).toBe('{"action":"continue"}');
        expect(page.querySelector('[data-or3-ssr-auth-form]')!.getAttribute('data-or3-pending')).toBe('continue');
    });

    it('installs once, and stops recording once taken', async () => {
        const page = await loadServerPage();
        const state = earlyWindow().__or3LockIntent;
        new Function(BASIC_AUTH_EARLY_INTENT_SCRIPT)();
        expect(earlyWindow().__or3LockIntent).toBe(state);
        expect(takeEarlyBasicAuthIntent()).toBeNull();
        expect(earlyWindow().__or3LockIntent).toBeUndefined();
        click(page.querySelector('.lock-page-sign-in')!);
        expect(state?.action).toBeNull();
        expect(page.querySelector('[data-or3-ssr-auth-form]')!.hasAttribute('data-or3-pending')).toBe(false);
        expect(takeEarlyBasicAuthIntent()).toBeNull();
    });

    it('is not replayed by a later client-rendered form once its markup is gone', async () => {
        const page = await loadServerPage();
        click(page.querySelector('.lock-page-sign-in')!);
        // The app navigated away during hydration, before the form set up.
        page.remove();
        const wrapper = mount(BasicAuthSsrForm, { global: { stubs } });
        expect((wrapper.vm as unknown as FormApi).snapshot().pendingAction).toBeNull();
        expect(earlyWindow().__or3LockIntent).toBeUndefined();
        wrapper.unmount();
    });
});

describe('hydration', () => {
    it('adopts an action recorded before hydration without a mismatch, exactly once', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const page = await loadServerPage();
        const input = page.querySelector<HTMLInputElement>('input[data-or3-ssr-email]')!;
        input.value = 'ada@example.com';
        input.focus();
        pressEnter(input);

        const { app, form } = hydrate(page);
        const mismatches = [...warn.mock.calls, ...error.mock.calls].flat().map(String).filter((text) => /mismatch/i.test(text));
        expect(mismatches).toEqual([]);
        expect(earlyWindow().__or3LockIntent).toBeUndefined();
        expect(form().snapshot()).toEqual({ email: 'ada@example.com', focus: 'email', pendingAction: 'continue' });
        // An action queued for replay releases the handoff even with focus inside.
        expect(form().held).toBe(false);
        // The hydrated form keeps the first action.
        click(page.querySelector('.lock-page-sign-in')!);
        await nextTick();
        expect(form().snapshot().pendingAction).toBe('continue');
        expect(page.querySelector('[data-or3-ssr-auth-form]')!.getAttribute('data-or3-pending')).toBe('continue');
        app.unmount();
    });

    it('keeps the address and focus when nothing was queued, and holds the handoff', async () => {
        const page = await loadServerPage();
        const input = page.querySelector<HTMLInputElement>('input[data-or3-ssr-email]')!;
        input.value = 'typed@example.com';
        input.focus();
        const { app, form } = hydrate(page);
        expect(input.value).toBe('typed@example.com');
        expect(document.activeElement).toBe(input);
        expect(form().snapshot()).toEqual({ email: 'typed@example.com', focus: 'email', pendingAction: null });
        expect(form().held).toBe(true);
        expect(page.querySelector('[data-or3-ssr-auth-form]')!.hasAttribute('data-or3-pending')).toBe(false);
        app.unmount();
    });
});

describe('after hydration', () => {
    it.each([{}, { basicAuthUsernames: true, registrationMode: 'invite_only' }])(
        'retains native email validation for legacy providers and invitations (%j)', (config) => {
            testRuntimeConfig.value.public = config;
            const wrapper = mount(BasicAuthSsrForm, { global: { stubs } });
            expect(wrapper.get('input').attributes('type')).toBe('email');
            expect(wrapper.text()).toContain('Continue with email');
            wrapper.unmount();
        }
    );

    it('queues the first action and reports the focused control', async () => {
        const wrapper = mount(BasicAuthSsrForm, { global: { stubs }, attachTo: document.body });
        const input = wrapper.get('input[name="email"]');
        expect(input.attributes('placeholder')).toBe('Username or email');
        expect(wrapper.text()).toContain('Continue');
        expect(wrapper.text()).toContain('Existing account?');
        await input.setValue('ada@example.com');
        (wrapper.get('.lock-page-sign-in').element as HTMLButtonElement).focus();
        await wrapper.get('.lock-page-sign-in').trigger('click');
        // A second click while the provider form loads cannot queue another action.
        await wrapper.get('button.lock-page-continue').trigger('click');
        const form = wrapper.vm as unknown as FormApi;
        expect(form.snapshot()).toEqual({ email: 'ada@example.com', focus: 'sign-in', pendingAction: 'sign-in' });
        expect(wrapper.get('.lock-page-sign-in').attributes('aria-disabled')).toBe('true');
        expect(wrapper.get('[data-or3-ssr-auth-form]').attributes('data-or3-pending')).toBe('sign-in');
        wrapper.unmount();
    });

    it('queues continue on Enter in the field or on the button, but not mid-composition', async () => {
        const wrapper = mount(BasicAuthSsrForm, { global: { stubs } });
        const form = wrapper.vm as unknown as FormApi;
        await wrapper.get('input').trigger('keydown', { key: 'Enter', isComposing: true });
        expect(form.snapshot().pendingAction).toBeNull();
        await wrapper.get('button.lock-page-continue').trigger('keydown', { key: 'Enter' });
        expect(form.snapshot().pendingAction).toBe('continue');
    });

    it('holds the handoff while focused, and releases it when focus leaves', async () => {
        vi.useFakeTimers();
        const outside = document.body.appendChild(document.createElement('button'));
        const wrapper = mount(BasicAuthSsrForm, { global: { stubs }, attachTo: document.body });
        const form = wrapper.vm as unknown as FormApi;
        const input = wrapper.get('input').element as HTMLInputElement;
        expect(form.held).toBe(false);
        input.focus();
        expect(form.held).toBe(true);
        // Moving between the form's own controls keeps the hold.
        (wrapper.get('.lock-page-sign-in').element as HTMLButtonElement).focus();
        vi.runAllTimers();
        expect(form.held).toBe(true);
        outside.focus();
        expect(form.held).toBe(true);
        vi.runAllTimers();
        expect(form.held).toBe(false);
        wrapper.unmount();
    });

    it('waits for the click when a press on its button blurs the field', async () => {
        vi.useFakeTimers();
        const wrapper = mount(BasicAuthSsrForm, { global: { stubs }, attachTo: document.body });
        const form = wrapper.vm as unknown as FormApi;
        const input = wrapper.get('input').element as HTMLInputElement;
        const continueButton = wrapper.get('button.lock-page-continue').element;
        input.focus();
        // Safari: the press blurs the field without focusing the button.
        continueButton.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        input.blur();
        vi.runAllTimers();
        expect(form.held).toBe(true);
        document.dispatchEvent(new Event('pointerup', { bubbles: true }));
        click(continueButton);
        await nextTick();
        expect(form.snapshot().pendingAction).toBe('continue');
        expect(form.held).toBe(false);
        vi.runAllTimers();
        expect(form.held).toBe(false);
        wrapper.unmount();
    });
});

describe('handoff to the provider form', () => {
    function providerForm() {
        const submitted = vi.fn();
        const signIn = vi.fn();
        const state = reactive({ email: '' });
        const ProviderForm = defineComponent({
            setup: () => () => h('div', [
                h('form', { onSubmit: (event: Event) => { event.preventDefault(); submitted(state.email); } }, [
                    h('input', {
                        type: 'email',
                        value: state.email,
                        onInput: (event: Event) => { state.email = (event.target as HTMLInputElement).value; },
                    }),
                    h('button', { type: 'submit', class: 'lock-page-continue' }, 'Continue with email'),
                ]),
                h('button', { type: 'button', class: 'lock-page-sign-in', onClick: () => signIn(state.email) }, 'Sign in'),
            ]),
        });
        const wrapper = mount(ProviderForm, { attachTo: document.body });
        return { wrapper, state, submitted, signIn };
    }

    it('continues with the same address and focus, through the provider\'s submit', () => {
        const { wrapper, state, submitted, signIn } = providerForm();
        applyBasicAuthHandoff(wrapper.element, { email: 'ada@example.com', focus: 'email', pendingAction: 'continue' });
        expect(state.email).toBe('ada@example.com');
        expect(document.activeElement).toBe(wrapper.get('input').element);
        expect(submitted).toHaveBeenCalledExactlyOnceWith('ada@example.com');
        expect(signIn).not.toHaveBeenCalled();
        wrapper.unmount();
    });

    it('opens sign-in from the focused Sign in control, so a closing dialog returns there', () => {
        const { wrapper, submitted, signIn } = providerForm();
        applyBasicAuthHandoff(wrapper.element, { email: 'ada@example.com', focus: 'sign-in', pendingAction: 'sign-in' });
        expect(document.activeElement).toBe(wrapper.get('.lock-page-sign-in').element);
        expect(signIn).toHaveBeenCalledExactlyOnceWith('ada@example.com');
        expect(submitted).not.toHaveBeenCalled();
        wrapper.unmount();
    });

    it('restores keyboard focus on the primary button without acting', () => {
        const { wrapper, submitted, signIn } = providerForm();
        applyBasicAuthHandoff(wrapper.element, { email: '', focus: 'continue', pendingAction: null });
        expect(document.activeElement).toBe(wrapper.get('button[type="submit"]').element);
        expect(submitted).not.toHaveBeenCalled();
        expect(signIn).not.toHaveBeenCalled();
        wrapper.unmount();
    });

    it('does nothing in a page without the provider\'s controls', () => {
        const host = document.body.appendChild(document.createElement('div'));
        host.innerHTML = '<p role="alert">Sign-in is unavailable.</p>';
        expect(() => applyBasicAuthHandoff(host, { email: 'ada@example.com', focus: 'email', pendingAction: 'continue' })).not.toThrow();
        applyBasicAuthHandoff(null, { email: 'ada@example.com', focus: 'email', pendingAction: 'continue' });
        expect(host.innerHTML).toBe('<p role="alert">Sign-in is unavailable.</p>');
    });
});
