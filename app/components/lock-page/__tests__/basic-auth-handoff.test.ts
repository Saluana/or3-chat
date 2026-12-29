import { testRuntimeConfig } from '../../../../tests/setup';
import { createSSRApp, defineComponent, h, nextTick, onMounted, reactive, ref, shallowRef, type App, type Component } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import BasicAuthSsrForm from '../BasicAuthSsrForm.vue';
import { BASIC_AUTH_EARLY_INTENT_SCRIPT, takeEarlyBasicAuthIntent } from '../basic-auth-early-intent';
import { type BasicAuthSsrFormApi, useBasicAuthHandoff } from '../basic-auth-handoff';

// Nuxt UI stand-ins with the real components' attribute and class placement.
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
    setup: (props, { slots }) => () => h('button', { type: props.type }, slots.default?.()),
});
const UFormField = defineComponent({ setup: (_props, { slots }) => () => h('div', slots.default?.()) });

/** The installed provider's form shape: a real form, submit button and Sign in link-button. */
function createProvider(username = false) {
    const calls = { continue: [] as string[], signIn: [] as string[] };
    const state = reactive({ email: '' });
    const ProviderForm = defineComponent({
        setup: () => () => h('div', { class: 'lock-page-auth' }, [
            h('form', { onSubmit: (event: Event) => { event.preventDefault(); calls.continue.push(state.email); } }, [
                h('input', {
                    type: username ? 'text' : 'email',
                    name: username ? 'email' : undefined,
                    value: state.email,
                    onInput: (event: Event) => { state.email = (event.target as HTMLInputElement).value; },
                }),
                h('button', { type: 'submit', class: 'lock-page-continue' }, 'Continue with email'),
            ]),
            h('button', { type: 'button', class: 'lock-page-sign-in', onClick: () => calls.signIn.push(state.email) }, 'Sign in'),
        ]),
    });
    return { ProviderForm, calls, state };
}

/** The welcome page's Basic Auth layout, reduced to the handoff. */
function createPage(provider: Component): Component {
    return defineComponent({
        setup() {
            const mounted = shallowRef(false);
            onMounted(() => { mounted.value = true; });
            const host = shallowRef<HTMLElement | null>(null);
            const form = shallowRef<BasicAuthSsrFormApi | null>(null);
            const ready = useBasicAuthHandoff({ mounted, form, host });
            return () => h('div', { ref: host, class: 'or3-view-stack' }, [
                ready.value ? h(provider) : h(BasicAuthSsrForm, { ref: form }),
            ]);
        },
    });
}

function withUi(app: App) {
    return app.component('UInput', UInput).component('UButton', UButton).component('UFormField', UFormField);
}

let app: App | null = null;

/** Server-render the page, then load it with the head script, before any app code runs. */
async function loadServerPage(page: Component): Promise<HTMLElement> {
    const container = document.createElement('div');
    container.innerHTML = await renderToString(withUi(createSSRApp(page)));
    document.body.append(container);
    new Function(BASIC_AUTH_EARLY_INTENT_SCRIPT)();
    return container;
}

async function hydrate(page: Component, container: HTMLElement) {
    app = withUi(createSSRApp(page));
    app.mount(container);
    await nextTick();
    await nextTick();
}

const click = (element: Element) => element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
const pressEnter = (element: Element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

const originalPublicConfig = testRuntimeConfig.value.public;
beforeEach(() => {
    testRuntimeConfig.value.public = { ...originalPublicConfig, basicAuthUsernames: true, registrationMode: 'open' };
});

afterEach(() => {
    testRuntimeConfig.value.public = originalPublicConfig;
    app?.unmount();
    app = null;
    takeEarlyBasicAuthIntent();
    document.body.innerHTML = '';
    vi.useRealTimers();
});

it('waits for the slotted form ref and snapshots it before allowing replacement', async () => {
    const mounted = shallowRef(false);
    const form = shallowRef<BasicAuthSsrFormApi | null>(null);
    const ready = useBasicAuthHandoff({ mounted, form, host: shallowRef(null) });
    mounted.value = true;
    await nextTick();
    expect(ready.value).toBe(false);

    const snapshot = vi.fn(() => {
        expect(ready.value).toBe(false);
        return { email: 'ada@example.com', focus: 'email', pendingAction: 'continue' } as const;
    });
    form.value = { held: false, snapshot };
    await nextTick();
    expect(snapshot).toHaveBeenCalledOnce();
    expect(ready.value).toBe(true);
});

it('passes a username typed before hydration into the updated provider', async () => {
    const { ProviderForm, calls } = createProvider(true);
    const page = createPage(ProviderForm);
    const container = await loadServerPage(page);
    const input = container.querySelector<HTMLInputElement>('input[data-or3-ssr-email]')!;
    expect(input.type).toBe('text');
    input.value = 'alice_7';
    pressEnter(input);
    await hydrate(page, container);
    expect(calls.continue).toEqual(['alice_7']);
});

it('replays a Sign in tap made before hydration in the provider form, once', async () => {
    const { ProviderForm, calls } = createProvider();
    const page = createPage(ProviderForm);
    const container = await loadServerPage(page);
    const input = container.querySelector<HTMLInputElement>('input[data-or3-ssr-email]')!;
    input.value = 'ada@example.com';
    click(container.querySelector('.lock-page-sign-in')!);
    click(container.querySelector('.lock-page-sign-in')!);
    click(container.querySelector('.lock-page-continue')!);

    await hydrate(page, container);
    expect(container.querySelector('[data-or3-ssr-auth-form]')).toBeNull();
    expect(calls.signIn).toEqual(['ada@example.com']);
    expect(calls.continue).toEqual([]);
    expect(container.querySelector<HTMLInputElement>('input[type="email"]')!.value).toBe('ada@example.com');
});

it('replays Enter typed before hydration as the provider form\'s submit, with focus kept', async () => {
    const { ProviderForm, calls } = createProvider();
    const page = createPage(ProviderForm);
    const container = await loadServerPage(page);
    const input = container.querySelector<HTMLInputElement>('input[data-or3-ssr-email]')!;
    input.focus();
    input.value = 'grace@example.com';
    pressEnter(input);
    pressEnter(input);

    await hydrate(page, container);
    expect(calls.continue).toEqual(['grace@example.com']);
    expect(calls.signIn).toEqual([]);
    const providerInput = container.querySelector<HTMLInputElement>('input[type="email"]')!;
    expect(providerInput.hasAttribute('data-or3-ssr-email')).toBe(false);
    expect(document.activeElement).toBe(providerInput);
});

it('keeps someone typing in the server form until they act, then continues once', async () => {
    const { ProviderForm, calls } = createProvider();
    const page = createPage(ProviderForm);
    const container = await loadServerPage(page);
    const input = container.querySelector<HTMLInputElement>('input[data-or3-ssr-email]')!;
    input.focus();
    input.value = 'lin';

    await hydrate(page, container);
    // Still the same field: a phone keyboard stays open.
    expect(container.querySelector('[data-or3-ssr-auth-form]')).not.toBeNull();
    expect(document.activeElement).toBe(input);
    input.value = 'lin@example.com';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    pressEnter(input);
    await nextTick();
    await nextTick();
    expect(container.querySelector('[data-or3-ssr-auth-form]')).toBeNull();
    expect(calls.continue).toEqual(['lin@example.com']);
    // Later presses belong to the provider form alone.
    pressEnter(container.querySelector('input[type="email"]')!);
    expect(calls.continue).toEqual(['lin@example.com']);
});

it('swaps at mount without acting when nothing was done', async () => {
    const { ProviderForm, calls } = createProvider();
    const page = createPage(ProviderForm);
    const container = await loadServerPage(page);
    await hydrate(page, container);
    expect(container.querySelector('[data-or3-ssr-auth-form]')).toBeNull();
    expect(container.querySelector('button[type="submit"]')).not.toBeNull();
    expect(calls).toEqual({ continue: [], signIn: [] });
    expect(document.activeElement).toBe(document.body);
});

it('shows the fallback when no provider form exists, without leaving a dead form', async () => {
    const Unavailable = defineComponent({ setup: () => () => h('p', { role: 'alert' }, 'Sign-in is unavailable.') });
    const page = createPage(Unavailable);
    const container = await loadServerPage(page);
    click(container.querySelector('.lock-page-continue')!);
    await hydrate(page, container);
    expect(container.querySelector('[data-or3-ssr-auth-form]')).toBeNull();
    expect(container.textContent).toContain('Sign-in is unavailable.');
});
