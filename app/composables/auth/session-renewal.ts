import type { InjectionKey } from 'vue';

// The auth plugin owns identity changes, rate limits and in-flight deduplication.
// A valid session needs neither a request nor an extra async turn.
export const renewExpiredSessionKey: InjectionKey<() => Promise<void> | undefined> =
    Symbol('renewExpiredSession');
