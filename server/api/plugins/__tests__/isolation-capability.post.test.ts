import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { activate, expectStatus, grants, makeEvent, request, resetRequest } from './isolation-request.fixture';
import { livePackage, resetLivePackage } from './isolation-package.fixture';
import type { PluginGrantReviewSnapshot } from '~~/shared/plugins/grant-review';
import {
    resolveHostActivation,
    revokeHostActivation,
    type HostActivationRecord,
} from '../../../utils/plugins/isolation/activation-registry';
import { getActivationAdmissionStats } from '../../../utils/plugins/isolation/activation-admission';

/**
 * Authorization tests for the portable capability endpoint (finding 1).
 *
 * The endpoint is the authenticated bridge between a sandbox and server-owned
 * capabilities. Its identity is a server-minted activation handle: plugin,
 * workspace, user, generation, package digest and grants come from the sealed
 * record, never from the request. These tests pin the refusals: the mutation
 * guard runs first, then session + workspace write, then the handle and its
 * live state (session, enabled, access, selected package), and only then the
 * capability, which is dispatched through the host RPC broker.
 */

const settingsValues = new Map<string, string>();
const settingsStore = {
    get: vi.fn(async (workspaceId: string, key: string) =>
        settingsValues.get(`${workspaceId}:${key}`) ?? null
    ),
    set: vi.fn(async (workspaceId: string, key: string, value: string) => {
        settingsValues.set(`${workspaceId}:${key}`, value);
    }),
    compareAndSet: vi.fn(
        async (workspaceId: string, key: string, expected: string | null, next: string) => {
            const fullKey = `${workspaceId}:${key}`;
            const current = settingsValues.get(fullKey) ?? null;
            if (current !== expected) return false;
            settingsValues.set(fullKey, next);
            return true;
        }
    ),
};
vi.mock('../../../admin/stores/registry', () => ({
    getWorkspaceSettingsStore: () => settingsStore,
}));

const resolveConnectionServiceMock = vi.fn();
vi.mock('../../../utils/plugins/connections/resolve', () => ({
    resolveConnectionService: resolveConnectionServiceMock,
}));

const listProvidersMock = vi.fn((): Array<{ readonly id: string }> => []);
vi.mock('../../../utils/plugins/connections/providers/registry', () => ({
    listConnectionProviders: listProvidersMock,
}));

vi.mock('../../../utils/plugins/connections/transport', () => ({
    createFetchConnectionTransport: () => async () => ({ status: 200, headers: {}, body: '{}' }),
}));

const dispatchMock = vi.fn();
vi.mock('../../../utils/plugins/connections/dispatch', () => ({
    dispatchApprovedConnectionOperation: dispatchMock,
}));

const descriptorsMock = vi.fn(
    async (): Promise<{ setup: null; policy: unknown; problems: unknown[] }> => ({
        setup: null,
        policy: null,
        problems: [],
    })
);
const toDispatchPolicyMock = vi.fn((): unknown => null);
vi.mock('../../../utils/plugins/setup/load-descriptors', () => ({
    loadPackageDescriptors: descriptorsMock,
    toConnectionDispatchPolicy: toDispatchPolicyMock,
}));

type MockCapabilityMethod = {
    method: string;
    grant: string;
    handler: (...args: any[]) => unknown;
};
const aiFactoryMock = vi.fn(
    (_input: unknown): MockCapabilityMethod => ({
        method: 'ai.complete',
        grant: 'network.http',
        handler: async () => ({ text: 'ok' }),
    })
);
vi.mock('../../../utils/plugins/ai/plugin-invocation', () => ({
    PLUGIN_AI_COMPLETE_METHOD: 'ai.complete',
    createPluginAiCompleteMethod: aiFactoryMock,
}));

const providerFactoryMock = vi.fn((_options: unknown) => ({ complete: async () => ({}) }));
vi.mock('../../../utils/plugins/ai/openrouter-client', () => ({
    createOpenRouterPluginProvider: (options: unknown) => providerFactoryMock(options),
}));

vi.mock('../../../utils/plugins/connections/broker-binding', () => ({
    CONNECTIONS_DISPATCH_METHOD: 'connections.dispatch',
}));

const handler = (await import('../isolation/capability.post')).default as (
    event: H3Event
) => Promise<unknown>;

/** Captures the close listener so a test can simulate a client disconnect. */
function makeCloseableEvent(): {
    event: H3Event;
    close: (writableEnded?: boolean) => void;
} {
    let listener: (() => void) | null = null;
    let writableEnded = false;
    const res = {
        on: (name: string, next: () => void) => {
            if (name === 'close') listener = next;
        },
        off: () => undefined,
        get writableEnded() {
            return writableEnded;
        },
    };
    return {
        event: makeEvent(res),
        close: (ended = false) => {
            writableEnded = ended;
            listener?.();
        },
    };
}

/** Assert one refusal without calling the handler a second time. */
async function expectFailure(
    promise: Promise<unknown>,
    statusCode: number,
    code?: string
): Promise<void> {
    const error = await promise.then(
        () => {
            throw new Error('Expected the handler to refuse');
        },
        (caught: unknown) =>
            caught as { statusCode?: number; data?: { code?: string } }
    );
    expect(error.statusCode).toBe(statusCode);
    if (code !== undefined) expect(error.data?.code).toBe(code);
}

describe('POST /api/plugins/isolation/capability', () => {
    let record: HostActivationRecord;

    function modelsRequest({ activationId }: HostActivationRecord, requestId?: string) {
        return { activationId, method: 'ai.models', ...(requestId && { requestId }) };
    }

    function completionRequest({ activationId }: HostActivationRecord, requestId?: string, deadlineMs?: number) {
        return {
            activationId,
            method: 'ai.complete',
            params: { model: 'm', prompt: 'p' },
            ...(requestId && { requestId }),
            ...(deadlineMs !== undefined && { deadlineMs }),
        };
    }

    function dispatchRequest({ activationId }: HostActivationRecord, requestId?: string) {
        return {
            activationId,
            method: 'connections.dispatch',
            params: { ref: 'orc_a_r1', operationId: 'items.list', url: 'https://x.test/v1/' },
            ...(requestId && { requestId }),
        };
    }

    function configureModel(extra: { openrouterBaseUrl?: string; openaiApiKey?: string } = {}) {
        request.config.mockReturnValue({
            auth: { enabled: true },
            openrouterApiKey: 'sk-or-host',
            ...extra,
            admin: {
                pluginModuleLoaderV2Enabled: true,
                pluginModelPrices: { m: { promptPerMillion: 1, completionPerMillion: 2 } },
                pluginAllowedModels: ['m'],
            },
        });
    }

    function useCompletionHandler(handler: MockCapabilityMethod['handler']) {
        aiFactoryMock.mockReturnValue({ method: 'ai.complete', grant: 'network.http', handler });
    }

    function useDurableConnection(lookupGate?: Promise<void>, scopes = ['read:items']) {
        resolveConnectionServiceMock.mockReturnValue({
            service: {
                resolve: vi.fn(async () => {
                    if (lookupGate) await lookupGate;
                    return { status: 'resolved', connection: { providerId: 'fake.provider', scopes } };
                }),
                revealCredential: vi.fn(() => 'tok_live_123'),
            },
            storeId: 'durable',
            durable: true,
        });
        listProvidersMock.mockReturnValue([{ id: 'fake.provider' }]);
        descriptorsMock.mockResolvedValue({ setup: null, policy: { id: 'p' }, problems: [] });
        toDispatchPolicyMock.mockReturnValue({ connections: [], destinations: [] });
    }

    afterEach(() => vi.unstubAllEnvs());

    beforeEach(() => {
        // Credential absence must not depend on a developer's configured key.
        vi.stubEnv('OPENROUTER_API_KEY', '');
        resetRequest({
            owner: true,
            config: { admin: { pluginModuleLoaderV2Enabled: true }, openrouterApiKey: '' },
        });
        resetLivePackage();
        settingsValues.clear();
        descriptorsMock.mockReset();
        providerFactoryMock.mockReset();
        settingsStore.get.mockReset();
        settingsStore.set.mockClear();
        settingsStore.compareAndSet.mockClear();
        aiFactoryMock.mockReset();
        dispatchMock.mockReset();
        resolveConnectionServiceMock.mockReset();
        listProvidersMock.mockReset();
        toDispatchPolicyMock.mockReset();
        record = activate();
        request.body.mockResolvedValue({
            activationId: record.activationId,
            method: 'unknown.method',
            params: {},
        });
    });

    // Operator restrictions must deny an otherwise usable package before dispatch.
    it.each([
        { disableNonCorePlugins: true },
        { pluginRuntimeLoaderEnabled: false },
        { pluginModuleLoaderV2Enabled: false },
        { pluginModuleLoaderV2WorkspaceIds: ['other-workspace'] },
    ])('enforces operator runtime policy %j', async policy => {
        request.config.mockReturnValue({ ...request.config(), admin: { pluginModuleLoaderV2Enabled: true, ...policy } });
        await expectStatus(handler(makeEvent()), 403);
        expect(dispatchMock).not.toHaveBeenCalled();
        expect(aiFactoryMock).not.toHaveBeenCalled();
        expect(resolveHostActivation(record.activationId)).toMatchObject({ ok: false });
    });

    it('runs the mutation guard before reading anything else', async () => {
        request.mutation.mockImplementation(() => {
            throw Object.assign(new Error('Missing mutation intent'), { statusCode: 403 });
        });
        await expectStatus(handler(makeEvent()), 403);
        expect(request.body).not.toHaveBeenCalled();
    });

    it('requires an authenticated workspace session', async () => {
        request.session.mockResolvedValue({
            authenticated: false,
            user: null,
            workspace: null,
        });
        request.requireSession.mockImplementation(() => {
            throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
        });
        await expectStatus(handler(makeEvent()), 401);

        request.session.mockResolvedValue({
            authenticated: true,
            user: { id: 'user_1' },
            workspace: null,
        });
        await expectStatus(handler(makeEvent()), 401);
    });

    it('refuses an activation handle this host never minted', async () => {
        request.body.mockResolvedValue({
            activationId: 'act_forged',
            method: 'ai.models',
        });
        await expectFailure(handler(makeEvent()), 403, 'activation-unknown');
    });

    it('refuses a missing handle instead of falling back to pluginId/generation', async () => {
        request.body.mockResolvedValue({
            pluginId: 'example.plugin',
            generation: 99,
            method: 'ai.models',
        });
        await expectStatus(handler(makeEvent()), 400);
    });

    it('refuses an expired activation', async () => {
        const expired = activate({ ttlMs: -1 });
        request.body.mockResolvedValue(modelsRequest(expired));
        await expectFailure(handler(makeEvent()), 409, 'activation-expired');
    });

    it('revokes an activation used from another session', async () => {
        request.body.mockResolvedValue(modelsRequest(record));
        request.session.mockResolvedValue({
            authenticated: true,
            user: { id: 'user_2' },
            workspace: { id: 'ws_1' },
        });
        await expectFailure(handler(makeEvent()), 403, 'activation-session-mismatch');

        // The handle does not survive the refusal.
        request.session.mockResolvedValue({
            authenticated: true,
            user: { id: 'user_1' },
            workspace: { id: 'ws_1' },
        });
        await expectFailure(handler(makeEvent()), 409, 'activation-revoked');
    });

    it('revokes the activation when the plugin is disabled or its package changed', async () => {
        livePackage.enabled.mockResolvedValueOnce([]);
        await expectStatus(handler(makeEvent()), 403);
        await expectStatus(handler(makeEvent()), 409);

        const second = activate();
        request.body.mockResolvedValue(modelsRequest(second));
        livePackage.resolve.mockResolvedValue({
            pluginId: 'example.plugin',
            path: '/extensions/example',
            source: 'package',
            digest: `sha256-${'d'.repeat(64)}`,
        });
        await expectFailure(handler(makeEvent()), 409, 'activation-stale');
        await expectFailure(handler(makeEvent()), 409, 'activation-revoked');
    });

    it('ignores a caller-supplied pluginId and generation', async () => {
        configureModel();
        const governed = vi.fn(async (_params: unknown, _context: unknown) => ({ text: 'ok' }));
        useCompletionHandler(governed);
        request.body.mockResolvedValue({
            activationId: record.activationId,
            pluginId: 'other.plugin',
            generation: 999,
            method: 'ai.complete',
            params: { model: 'm', prompt: 'p' },
            requestId: 'rpc-forged',
        });

        await expect(handler(makeEvent())).resolves.toMatchObject({
            ok: true,
            result: { text: 'ok' },
        });
        expect(governed.mock.calls[0]![1]).toMatchObject({
            pluginId: 'example.plugin',
            workspaceId: 'ws_1',
            userId: 'user_1',
            generation: record.generation,
        });
    });

    it('does not let network.http spend on OpenAI images', async () => {
        request.body.mockResolvedValue({
            activationId: record.activationId,
            method: 'ai.images.generate',
            params: { prompt: 'test' },
        });
        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 403,
            data: { rpcCode: 'grant-denied' },
        });
    });

    it('refuses a capability the sealed grant review does not approve', async () => {
        const unapproved = activate({ approved: ['storage.read'] });
        request.config.mockReturnValue({
            auth: { enabled: true },
            openrouterApiKey: 'sk-or-host',
            admin: { pluginModuleLoaderV2Enabled: true },
        });
        request.body.mockResolvedValue(modelsRequest(unapproved));
        livePackage.review.mockResolvedValueOnce(grants(['storage.read']));
        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 403,
            data: { rpcCode: 'grant-denied' },
        });
    });

    it('rebuilds the governed method from the durable identity ledger per activation', async () => {
        configureModel({ openrouterBaseUrl: 'https://openrouter.ai/api/v1' });
        const governed = vi.fn(async (_params: unknown, _context: unknown) => ({ text: 'ok' }));
        useCompletionHandler(governed);
        const second = activate();

        request.body.mockResolvedValue(completionRequest(record));
        await handler(makeEvent());
        request.body.mockResolvedValue(completionRequest(second));
        await handler(makeEvent());

        // The governor is intentionally request-scoped; the durable settings
        // ledger, not an unbounded process map, carries identity spend forward.
        expect(aiFactoryMock).toHaveBeenCalledTimes(2);
    });

    it('refuses an unknown capability method', async () => {
        request.body.mockResolvedValue({
            activationId: record.activationId,
            method: 'unknown.method',
        });
        await expectStatus(handler(makeEvent()), 400);
    });

    it('refuses ai.complete without a host provider credential', async () => {
        request.body.mockResolvedValue(completionRequest(record));
        await expectStatus(handler(makeEvent()), 503);
        expect(aiFactoryMock).not.toHaveBeenCalled();
    });

    it('offers ai.complete with only an OpenAI key when the allowlist names an OpenAI model', async () => {
        request.config.mockReturnValue({
            auth: { enabled: true },
            openaiApiKey: 'sk-openai-host',
            openaiBaseUrl: 'https://gateway.example/v1',
            admin: {
                pluginModuleLoaderV2Enabled: true,
                pluginModelPrices: { '@openai/m': { promptPerMillion: 1, completionPerMillion: 2 } },
                pluginAllowedModels: ['@openai/m'],
            },
        });
        request.body.mockResolvedValue({
            activationId: record.activationId,
            method: 'ai.complete',
            params: { model: '@openai/m', prompt: 'p' },
            requestId: 'rpc-openai',
        });

        await expect(handler(makeEvent())).resolves.toMatchObject({ ok: true, result: { text: 'ok' } });
        expect(providerFactoryMock).toHaveBeenCalledTimes(1);
        expect(providerFactoryMock.mock.calls[0]![0]).toMatchObject({
            apiKey: undefined,
            openAi: { apiKey: 'sk-openai-host', baseUrl: 'https://gateway.example/v1' },
        });
    });

    it('never resolves the OpenAI key for an allowlist without OpenAI models', async () => {
        configureModel({ openaiApiKey: 'sk-openai-host' });
        request.body.mockResolvedValue(completionRequest(record, 'rpc-openrouter'));

        await expect(handler(makeEvent())).resolves.toMatchObject({ ok: true });
        expect(providerFactoryMock.mock.calls[0]![0]).toMatchObject({ apiKey: 'sk-or-host', openAi: { apiKey: undefined } });
    });

    it('discloses the approved models with prices and limits (phase 9)', async () => {
        configureModel();
        request.body.mockResolvedValue(modelsRequest(record, 'rpc-models'));
        await expect(handler(makeEvent())).resolves.toMatchObject({
            ok: true,
            result: {
                configured: true,
                models: [
                    {
                        id: 'm',
                        label: 'm',
                        priced: true,
                        promptPerMillion: 1,
                        completionPerMillion: 2,
                    },
                ],
            },
        });
    });

    it('reports an unconfigured model allowlist without refusing the disclosure', async () => {
        request.body.mockResolvedValue(modelsRequest(record, 'rpc-models-empty'));
        await expect(handler(makeEvent())).resolves.toMatchObject({
            ok: true,
            result: { configured: false, models: [] },
        });
    });

    it('routes ai.complete through the governed factory with host prices', async () => {
        configureModel({ openrouterBaseUrl: 'https://openrouter.ai/api/v1' });
        request.body.mockResolvedValue(completionRequest(record, 'rpc-1'));
        const governed = vi.fn(async (_params: unknown, _context: unknown) => ({ text: 'ok' }));
        useCompletionHandler(governed);

        await expect(handler(makeEvent())).resolves.toMatchObject({
            ok: true,
            result: { text: 'ok' },
        });
        expect(aiFactoryMock).toHaveBeenCalledTimes(1);
        const factoryInput = aiFactoryMock.mock.calls[0]![0] as {
            prices: Record<string, unknown>;
            allowedModels: string[];
        };
        expect(factoryInput.prices).toMatchObject({
            m: { promptPerMillion: 1, completionPerMillion: 2 },
        });
        expect(factoryInput.allowedModels).toEqual(['m']);
        expect(governed.mock.calls[0]![1]).toMatchObject({
            pluginId: 'example.plugin',
            workspaceId: 'ws_1',
            userId: 'user_1',
            generation: record.generation,
        });
    });

    it('aborts an in-flight handler when the client disconnects', async () => {
        configureModel({ openrouterBaseUrl: 'https://openrouter.ai/api/v1' });
        let aborted = false;
        const governed = vi.fn(
            async (_params: unknown, context: { signal: AbortSignal }) =>
                await new Promise((resolve) => {
                    context.signal.addEventListener('abort', () => {
                        aborted = true;
                        resolve({ text: 'aborted' });
                    });
                })
        );
        useCompletionHandler(governed);
        request.body.mockResolvedValue(completionRequest(record, 'rpc-abort'));

        const { event, close } = makeCloseableEvent();
        const pending = handler(event);
        await new Promise((resolve) => setTimeout(resolve, 0));
        close(false);

        await expectStatus(pending, 499);
        expect(aborted).toBe(true);
    });

    it('refuses connections.dispatch without a durable connection store', async () => {
        resolveConnectionServiceMock.mockReturnValue({
            service: {},
            storeId: 'memory',
            durable: false,
        });
        request.body.mockResolvedValue(dispatchRequest(record));
        await expectStatus(handler(makeEvent()), 503);
        expect(dispatchMock).not.toHaveBeenCalled();
    });

    it('refuses connections.dispatch when the selected package has no usable policy', async () => {
        resolveConnectionServiceMock.mockReturnValue({
            service: {
                resolve: vi.fn(),
                revealCredential: vi.fn(),
            },
            storeId: 'durable',
            durable: true,
        });
        descriptorsMock.mockResolvedValue({ setup: null, policy: null, problems: [] });
        request.body.mockResolvedValue(dispatchRequest(record));

        await expectStatus(handler(makeEvent()), 403);
        expect(dispatchMock).not.toHaveBeenCalled();
    });

    it('rejects a duplicate request ID across separate HTTP requests', async () => {
        request.body.mockResolvedValue(modelsRequest(record, 'rpc-cross-request-dup'));
        await expect(handler(makeEvent())).resolves.toMatchObject({ ok: true });

        // A second HTTP request reusing the same activation and request ID is
        // a replay, even though it gets a fresh broker.
        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 400,
            data: { rpcCode: 'replay' },
        });
    });

    it('rejects a reused request ID with a different method as a replay', async () => {
        request.body.mockResolvedValueOnce(modelsRequest(record, 'rpc-reused-id'));
        await expect(handler(makeEvent())).resolves.toMatchObject({ ok: true });

        // The same ID must never silently become a different side effect.
        request.body.mockResolvedValueOnce(completionRequest(record, 'rpc-reused-id'));
        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 400,
            data: {
                rpcCode: 'replay',
                details: { fingerprintMismatch: true, originalMethod: 'ai.models' },
            },
        });
    });

    it('allows the same request ID under different activations', async () => {
        const second = activate();
        request.body.mockResolvedValueOnce(modelsRequest(record, 'rpc-shared-id'));
        await expect(handler(makeEvent())).resolves.toMatchObject({ ok: true });

        request.body.mockResolvedValueOnce(modelsRequest(second, 'rpc-shared-id'));
        await expect(handler(makeEvent())).resolves.toMatchObject({ ok: true });
    });

    it('enforces the concurrency ceiling across simultaneous requests', async () => {
        configureModel({ openrouterBaseUrl: 'https://openrouter.ai/api/v1' });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        aiFactoryMock.mockReturnValue({
            method: 'ai.complete',
            grant: 'network.http',
            handler: async () => {
                await gate;
                return { text: 'ok' };
            },
        });
        let callIndex = 0;
        request.body.mockImplementation(async () => {
            callIndex += 1;
            return completionRequest(record, `rpc-concurrent-${callIndex}`);
        });

        const pending = Array.from({ length: 9 }, () =>
            handler(makeEvent()).then(
                (result) => ({ ok: true as const, result }),
                (error: unknown) => ({ ok: false as const, error })
            )
        );
        // Let every request reach the blocking handler before releasing.
        await new Promise((resolve) => setTimeout(resolve, 20));
        release();
        const results = await Promise.all(pending);

        const refused = results.filter((result) => !result.ok);
        expect(refused).toHaveLength(1);
        expect(refused[0]).toMatchObject({
            ok: false,
            error: expect.objectContaining({
                statusCode: 400,
                data: expect.objectContaining({ rpcCode: 'backpressure' }),
            }),
        });
    });

    it.each([
        ['unknown', 'internal', 500],
        ['network-failure', 'network-failure', 502],
        ['response-too-large', 'response-too-large', 502],
        ['rate-limit', 'rate-limit', 429],
        ['provider-outage', 'provider-outage', 503],
        ['deadline-exceeded', 'deadline-exceeded', 504],
    ] as const)(
        'reports a connection %s as an RPC failure', async (code, rpcCode, statusCode) => {
        useDurableConnection();
        dispatchMock.mockResolvedValue({ status: 'failed', code, operationId: 'items.list', message: 'failed' });
        request.body.mockResolvedValue(dispatchRequest(record, 'rpc-conn-failure'));
        await expect(handler(makeCloseableEvent().event)).rejects.toMatchObject({ statusCode, data: { rpcCode } });
    });

    it('threads the broker cancellation signal into connection dispatch', async () => {
        useDurableConnection();
        let observedSignal: AbortSignal | undefined;
        let aborted = false;
        dispatchMock.mockImplementation(async (input: { signal?: AbortSignal }) => {
            observedSignal = input.signal;
            await new Promise<void>((resolve, reject) => {
                input.signal?.addEventListener('abort', () => {
                    aborted = true;
                    reject(new Error('aborted'));
                });
            });
            return { status: 'ok', operationId: 'items.list', response: {} };
        });
        request.body.mockResolvedValue(dispatchRequest(record, 'rpc-conn-cancel'));

        const { event, close } = makeCloseableEvent();
        const pending = handler(event);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        close(false);

        await expectStatus(pending, 499);
        expect(observedSignal).toBeInstanceOf(AbortSignal);
        expect(aborted).toBe(true);
    });

    it('never starts the external request when cancellation lands during lookup', async () => {
        let releaseLookup!: () => void;
        const lookupGate = new Promise<void>((resolve) => {
            releaseLookup = resolve;
        });
        useDurableConnection(lookupGate, []);
        dispatchMock.mockResolvedValue({ status: 'ok', operationId: 'items.list', response: {} });
        request.body.mockResolvedValue(dispatchRequest(record, 'rpc-conn-precancel'));

        const { event, close } = makeCloseableEvent();
        const pending = handler(event);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        // Disconnect while the connection lookup is still suspended.
        close(false);
        releaseLookup();

        await expectStatus(pending, 499);
        expect(dispatchMock).not.toHaveBeenCalled();
    });

    it('refuses without admission when revocation lands during the grant lookup', async () => {
        let releaseLookup!: (review: PluginGrantReviewSnapshot) => void;
        const lookupGate = new Promise<PluginGrantReviewSnapshot>((resolve) => {
            releaseLookup = resolve;
        });
        livePackage.review.mockImplementationOnce(() => lookupGate);
        request.body.mockResolvedValue(modelsRequest(record, 'rpc-race-grant'));

        const pending = handler(makeEvent());
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        revokeHostActivation(record.activationId, 'plugin-disabled');
        releaseLookup(grants(['network.http']));

        await expectFailure(pending, 409, 'activation-revoked');
        // Refused before admission: no method was built and no admission
        // state was recreated for the dead handle.
        expect(aiFactoryMock).not.toHaveBeenCalled();
        expect(getActivationAdmissionStats(record.activationId)).toEqual({
            inFlight: 0,
            seen: 0,
            sideEffected: 0,
        });
    });

    it('refuses without dispatching when revocation lands during method preparation', async () => {
        configureModel({ openrouterBaseUrl: 'https://openrouter.ai/api/v1' });
        let releaseRead!: (raw: string | null) => void;
        const readGate = new Promise<string | null>((resolve) => {
            releaseRead = resolve;
        });
        settingsStore.get.mockImplementationOnce(() => readGate);
        const governed = vi.fn(async () => ({ text: 'ok' }));
        useCompletionHandler(governed);
        request.body.mockResolvedValue(completionRequest(record, 'rpc-race-prep'));

        const pending = handler(makeEvent());
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        // Revocation aborts the admission controller while the budget read is
        // still suspended; the abort must not be lost before dispatch.
        revokeHostActivation(record.activationId, 'plugin-disabled');
        releaseRead(null);

        await expectFailure(pending, 409, 'activation-revoked');
        expect(governed).not.toHaveBeenCalled();
        expect(getActivationAdmissionStats(record.activationId)).toEqual({
            inFlight: 0,
            seen: 0,
            sideEffected: 0,
        });
    });

    it('refuses preparation when the client is already disconnected', async () => {
        configureModel({ openrouterBaseUrl: 'https://openrouter.ai/api/v1' });
        request.body.mockResolvedValue(modelsRequest(record, 'rpc-early-disconnect'));
        const res = {
            on: () => undefined,
            off: () => undefined,
            writableEnded: false,
            destroyed: true,
        };

        await expectStatus(handler(makeEvent(res)), 499);
        // The slot was admitted and released, but no method was prepared.
        expect(aiFactoryMock).not.toHaveBeenCalled();
        expect(getActivationAdmissionStats(record.activationId).inFlight).toBe(0);
    });

    it('reports a mid-dispatch timeout as deadline-exceeded rather than cancelled', async () => {
        configureModel({ openrouterBaseUrl: 'https://openrouter.ai/api/v1' });
        aiFactoryMock.mockReturnValue({
            method: 'ai.complete',
            grant: 'network.http',
            handler: async () => {
                await new Promise((resolve) => setTimeout(resolve, 100));
                return { text: 'too late' };
            },
        });
        request.body.mockResolvedValue(completionRequest(record, 'rpc-dispatch-deadline', 10));

        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 504,
            data: { rpcCode: 'deadline-exceeded' },
        });
        expect(getActivationAdmissionStats(record.activationId).inFlight).toBe(0);
    });

    it('releases the admission slot at the deadline without waiting for a stalled preparation', async () => {
        configureModel({ openrouterBaseUrl: 'https://openrouter.ai/api/v1' });
        let releaseRead!: (raw: string | null) => void;
        const readGate = new Promise<string | null>((resolve) => {
            releaseRead = resolve;
        });
        settingsStore.get.mockImplementationOnce(() => readGate);
        const governed = vi.fn(async () => ({ text: 'ok' }));
        useCompletionHandler(governed);
        request.body.mockResolvedValue(completionRequest(record, 'rpc-prep-stall', 10));

        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 504,
            data: { rpcCode: 'deadline-exceeded' },
        });
        // Preparation is still suspended, but the slot was released at the
        // deadline instead of waiting for the stalled budget read.
        expect(getActivationAdmissionStats(record.activationId).inFlight).toBe(0);
        expect(governed).not.toHaveBeenCalled();
        releaseRead(null);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(governed).not.toHaveBeenCalled();
    });
});
