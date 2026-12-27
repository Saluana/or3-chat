/* @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
    validationOnlyMock,
    canStartWorkMock,
    trackMock,
    useRuntimeConfigMock,
    isWebhooksEnabledMock,
    resolveConfiguredWebhookStoreMock,
    createWebhookDispatcherMock,
    createWebhookEventBridgeMock,
    stopActiveWebhookRuntimeMock,
    setActiveWebhookRuntimeMock,
} = vi.hoisted(() => ({
    validationOnlyMock: vi.fn(() => false),
    canStartWorkMock: vi.fn(() => true),
    trackMock: vi.fn(<T>(work: Promise<T>) => work),
    useRuntimeConfigMock: vi.fn(),
    isWebhooksEnabledMock: vi.fn(),
    resolveConfiguredWebhookStoreMock: vi.fn(),
    createWebhookDispatcherMock: vi.fn(),
    createWebhookEventBridgeMock: vi.fn(),
    stopActiveWebhookRuntimeMock: vi.fn(),
    setActiveWebhookRuntimeMock: vi.fn(),
}));

vi.mock('../../utils/shutdown/runtime', () => ({ getShutdownRuntime: () => ({ controller: { validationOnly: validationOnlyMock, canStartWork: canStartWorkMock, track: trackMock } }) }));

vi.mock('#imports', () => ({
    useRuntimeConfig: useRuntimeConfigMock,
}));

vi.mock('../../utils/webhooks/is-webhooks-enabled', () => ({
    isWebhooksEnabled: isWebhooksEnabledMock,
}));

vi.mock('../../utils/webhooks/store/resolve-store', () => ({
    resolveConfiguredWebhookStore: resolveConfiguredWebhookStoreMock,
}));

vi.mock('../../utils/webhooks/dispatcher', () => ({
    createWebhookDispatcher: createWebhookDispatcherMock,
}));

vi.mock('../../utils/webhooks/event-bridge', () => ({
    createWebhookEventBridge: createWebhookEventBridgeMock,
}));

vi.mock('../../utils/webhooks/runtime', () => ({
    getActiveWebhookRuntime: vi.fn(() => null),
    setActiveWebhookRuntime: setActiveWebhookRuntimeMock,
    stopActiveWebhookRuntime: stopActiveWebhookRuntimeMock,
}));

vi.mock('nitropack/runtime', () => ({
    defineNitroPlugin: (handler: unknown) => handler,
}));

function createRuntimeConfig(overrides?: Partial<ReturnType<typeof baseConfig>>) {
    return {
        ...baseConfig(),
        ...overrides,
        webhooks: {
            ...baseConfig().webhooks,
            ...overrides?.webhooks,
        },
    };
}

function baseConfig() {
    return {
        auth: { enabled: true },
        security: { forceHttps: true },
        webhooks: {
            enabled: true,
            rateLimitPerMinute: 25,
            deliveryTimeoutMs: 2_500,
            blockPrivateIps: true,
            encryptionKey: 'test-encryption-key',
            maxRetryHours: 6,
            logRetentionHours: 48,
        },
    };
}

function createNitroApp() {
    return {
        hooks: {
            hook: vi.fn(),
            callHook: vi.fn(),
        },
    } as any;
}

describe('webhook Nitro plugin runtime', () => {
    it('RB-2 validation never claims or delivers enabled webhook work', async () => {
        validationOnlyMock.mockReturnValue(true);
        const plugin = (await import('../20.webhooks')).default;
        await plugin(createNitroApp());
        expect(resolveConfiguredWebhookStoreMock).not.toHaveBeenCalled();
        expect(createWebhookDispatcherMock).not.toHaveBeenCalled();
        expect(createWebhookEventBridgeMock).not.toHaveBeenCalled();
    });
    beforeEach(() => {
        vi.useFakeTimers();
        validationOnlyMock.mockReturnValue(false);

        useRuntimeConfigMock.mockReset().mockReturnValue(createRuntimeConfig());
        isWebhooksEnabledMock.mockReset().mockReturnValue(true);
        resolveConfiguredWebhookStoreMock.mockReset().mockReturnValue({
            purgeExpiredLogs: vi.fn().mockResolvedValue(0),
            resetStaleInFlightDeliveries: vi.fn().mockResolvedValue(0),
        });
        createWebhookDispatcherMock.mockReset().mockReturnValue({
            start: vi.fn(),
            stop: vi.fn(),
            claimAndProcess: vi.fn().mockResolvedValue(undefined),
        });
        createWebhookEventBridgeMock.mockReset().mockReturnValue({
            start: vi.fn(),
            stop: vi.fn(),
            refreshCustomHookListeners: vi.fn().mockResolvedValue(undefined),
        });
        stopActiveWebhookRuntimeMock.mockReset();
        setActiveWebhookRuntimeMock.mockReset();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it.each([[2, 1, 1], [1, 72, 0], [2, 2, 0]])('warns only at startup for retry %i and retention %i', async (maxRetryHours, logRetentionHours, warnings) => {
        const config = baseConfig();
        Object.assign(config.webhooks, { maxRetryHours, logRetentionHours });
        useRuntimeConfigMock.mockReturnValue(config);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { startWebhookRuntime } = await import('../20.webhooks');
        const runtime = startWebhookRuntime(createNitroApp());
        expect(warn).toHaveBeenCalledTimes(warnings);
        await vi.advanceTimersByTimeAsync(7_200_000);
        expect(warn).toHaveBeenCalledTimes(warnings);
        expect(createWebhookDispatcherMock.mock.calls[0]?.[1]).toMatchObject({ maxRetryHours, logRetentionHours });
        runtime?.stop();
    });

    it('starts the bridge and dispatcher when enabled', async () => {
        const { startWebhookRuntime } = await import('../20.webhooks');
        const nitroApp = createNitroApp();
        const runtime = startWebhookRuntime(nitroApp);

        expect(runtime).toBeTruthy();
        expect(resolveConfiguredWebhookStoreMock).toHaveBeenCalled();
        expect(createWebhookDispatcherMock).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                rateLimitPerMinute: 25,
                deliveryTimeoutMs: 2_500,
                blockPrivateIps: true,
                encryptionKey: 'test-encryption-key',
                maxRetryHours: 6,
            }),
            expect.any(String)
        );

        const dispatcher = createWebhookDispatcherMock.mock.results[0]?.value;
        const bridge = createWebhookEventBridgeMock.mock.results[0]?.value;

        expect(bridge.start).toHaveBeenCalledTimes(1);
        expect(dispatcher.start).toHaveBeenCalledTimes(1);

        runtime?.stop();
        expect(bridge.stop).toHaveBeenCalledTimes(1);
        expect(dispatcher.stop).toHaveBeenCalledTimes(1);
    });

    it('skips runtime startup when webhooks are disabled', async () => {
        const { startWebhookRuntime } = await import('../20.webhooks');
        isWebhooksEnabledMock.mockReturnValue(false);

        expect(startWebhookRuntime(createNitroApp())).toBeNull();
        expect(resolveConfiguredWebhookStoreMock).not.toHaveBeenCalled();
    });

    it('skips runtime startup when the encryption key is missing', async () => {
        const { startWebhookRuntime } = await import('../20.webhooks');
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        useRuntimeConfigMock.mockReturnValue(
            createRuntimeConfig({
                webhooks: {
                    ...baseConfig().webhooks,
                    encryptionKey: '',
                },
            })
        );

        expect(startWebhookRuntime(createNitroApp())).toBeNull();
        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('no encryption key')
        );
        expect(resolveConfiguredWebhookStoreMock).not.toHaveBeenCalled();
    });

    it('pauses deliveries while the server drains and lets it wait for a running batch', async () => {
        const { startWebhookRuntime } = await import('../20.webhooks');
        const runtime = startWebhookRuntime(createNitroApp());
        const config = createWebhookDispatcherMock.mock.calls[0]![1];

        canStartWorkMock.mockReturnValueOnce(false);
        expect(config.canStartWork()).toBe(false);
        const work = Promise.resolve();
        config.trackWork(work);
        expect(trackMock).toHaveBeenCalledWith(work);
        runtime?.stop();
    });

    it('keeps the hourly log cleanup alive after a store failure', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { startWebhookRuntime } = await import('../20.webhooks');
        const runtime = startWebhookRuntime(createNitroApp());
        const store = resolveConfiguredWebhookStoreMock.mock.results[0]?.value;
        store.purgeExpiredLogs.mockRejectedValueOnce(new Error('store unavailable'));

        await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);

        expect(store.purgeExpiredLogs).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenCalledWith('[webhooks] Log cleanup failed', expect.any(Error));
        runtime?.stop();
    });

    it('activates the runtime before Nitro starts serving requests', async () => {
        // Nitro calls plugins without awaiting them, so anything after an await
        // would lose the events emitted in the meantime.
        const plugin = (await import('../20.webhooks')).default as unknown as (nitroApp: unknown) => void;
        plugin(createNitroApp());
        expect(setActiveWebhookRuntimeMock).toHaveBeenCalledTimes(1);
    });

    it('the Nitro plugin resets previous runtime, installs a close hook, and stores the active runtime', async () => {
        const plugin = (await import('../20.webhooks')).default as (
            nitroApp: ReturnType<typeof createNitroApp>
        ) => Promise<void>;
        const nitroApp = createNitroApp();

        await plugin(nitroApp);

        expect(stopActiveWebhookRuntimeMock).toHaveBeenCalledTimes(1);
        expect(setActiveWebhookRuntimeMock).toHaveBeenCalledWith(
            expect.objectContaining({
                nitroApp,
            })
        );
        expect(nitroApp.hooks.hook).toHaveBeenCalledWith(
            'close',
            expect.any(Function)
        );
    });
});
