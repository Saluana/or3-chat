import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerClientAuthStatusResolver } from '~/composables/auth/useClientAuthStatus.client';
import { $fetch } from 'ofetch';
import { testRuntimeConfig } from '../../../../tests/setup';
import {
    confirmClientSignedOut,
    confirmSsrSignedOut,
    DEFAULT_SIGNED_OUT_CONFIRM_MS,
} from '../confirmClientSignedOut';

vi.mock('ofetch', () => ({ $fetch: vi.fn() }));

describe('confirmClientSignedOut', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        registerClientAuthStatusResolver(() => ({
            ready: true,
            authenticated: undefined,
        }));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('keeps a replacement registration when an older plugin disposes the same resolver', async () => {
        const resolver = () => ({ ready: true, authenticated: false });
        const old = registerClientAuthStatusResolver(resolver);
        const current = registerClientAuthStatusResolver(resolver);
        old();
        await expect(confirmClientSignedOut({ confirmMs: 0 })).resolves.toBe(true);
        current();
        await expect(confirmClientSignedOut({ confirmMs: 0 })).resolves.toBe(false);
    });

    it('returns false when auth status is not ready', async () => {
        registerClientAuthStatusResolver(() => ({
            ready: false,
            authenticated: undefined,
        }));

        const resultPromise = confirmClientSignedOut({ confirmMs: 400 });
        await vi.runAllTimersAsync();
        await expect(resultPromise).resolves.toBe(false);
    });

    it('returns false when authenticated is undefined', async () => {
        registerClientAuthStatusResolver(() => ({
            ready: true,
            authenticated: undefined,
        }));

        const resultPromise = confirmClientSignedOut({ confirmMs: 400 });
        await vi.runAllTimersAsync();
        await expect(resultPromise).resolves.toBe(false);
    });

    it('returns false when authenticated', async () => {
        registerClientAuthStatusResolver(() => ({
            ready: true,
            authenticated: true,
        }));

        const resultPromise = confirmClientSignedOut({ confirmMs: 400 });
        await vi.runAllTimersAsync();
        await expect(resultPromise).resolves.toBe(false);
    });

    it('returns true when signed-out is sustained across the confirm window', async () => {
        registerClientAuthStatusResolver(() => ({
            ready: true,
            authenticated: false,
        }));

        const resultPromise = confirmClientSignedOut({
            confirmMs: DEFAULT_SIGNED_OUT_CONFIRM_MS,
        });
        await vi.advanceTimersByTimeAsync(DEFAULT_SIGNED_OUT_CONFIRM_MS);
        await expect(resultPromise).resolves.toBe(true);
    });

    it('takes two fresh checks separated by the confirmation window', async () => {
        const check = vi.fn(() => ({ ready: true, authenticated: false }));
        registerClientAuthStatusResolver(check);

        const result = confirmClientSignedOut();
        await vi.advanceTimersByTimeAsync(DEFAULT_SIGNED_OUT_CONFIRM_MS - 1);
        expect(check).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        await expect(result).resolves.toBe(true);
        expect(check).toHaveBeenCalledTimes(2);
    });

    it('returns false when status flips back to authenticated mid-wait', async () => {
        let authenticated: boolean | undefined = false;
        registerClientAuthStatusResolver(() => ({
            ready: true,
            authenticated,
        }));

        const resultPromise = confirmClientSignedOut({ confirmMs: 400 });
        authenticated = true;
        await vi.advanceTimersByTimeAsync(400);
        await expect(resultPromise).resolves.toBe(false);
    });
});

describe('confirmSsrSignedOut', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.mocked($fetch).mockReset();
    });

    it('counts the server render as the first Basic Auth host check', async () => {
        const previous = testRuntimeConfig.value;
        testRuntimeConfig.value = { ...previous, public: { ...previous.public, authProvider: 'basic-auth' } };
        try {
            await expect(confirmSsrSignedOut()).resolves.toBe(true);
            expect($fetch).not.toHaveBeenCalled();
        } finally {
            testRuntimeConfig.value = previous;
        }
    });

    it('still requires sustained SDK status for other providers', async () => {
        vi.useFakeTimers();
        registerClientAuthStatusResolver(() => ({ ready: true, authenticated: undefined }));
        const unknown = confirmSsrSignedOut({ confirmMs: 400 });
        await vi.runAllTimersAsync();
        await expect(unknown).resolves.toBe(false);

        registerClientAuthStatusResolver(() => ({ ready: true, authenticated: false }));
        const signedOut = confirmSsrSignedOut({ confirmMs: 400 });
        await vi.runAllTimersAsync();
        await expect(signedOut).resolves.toBe(true);
    });
});
