import { describe, expect, it } from 'vitest';
import {
    dispatchApprovedConnectionOperation,
} from '../dispatch';
import {
    OPENROUTER_CONNECTION_PROVIDER,
    OPENROUTER_SETUP_TEST_URL,
} from '../providers/openrouter';
import { createFakeProviderTransport } from '~~/shared/plugins/connections/fake-provider';
import { readBoundedBody } from '../bounded-body';
import { isTestableOperation } from '../setup-test';

/**
 * Qualification for the one real provider (task 4.12).
 *
 * The provider-specific cases run against the real OpenRouter descriptor
 * with a scripted transport, so the provider's declared
 * mechanisms, destinations, scopes and limits are what a real call would use.
 * No live network call is made and no credential is required.
 */
describe('OpenRouter connection provider qualification (4.12)', () => {
    it('reads, scans and projects a full-sized catalog and rejects a hidden credential', async () => {
        const data = Array.from({ length: 488 }, (_, index) => ({
            id: `provider/model-${index}`, name: 'Test', description: 'x'.repeat(1550), context_length: 8192,
            architecture: { input_modalities: ['text'], output_modalities: ['text'] },
            pricing: { prompt: '0', completion: '0' }, top_provider: { context_length: 8192 },
            supported_parameters: ['temperature'], endpoints: Array.from({ length: 5 }, () => ({
                pricing: { prompt: '0' }, name: 'provider',
            })),
        }));
        const dispatch = () => dispatchApprovedConnectionOperation({
            provider: OPENROUTER_CONNECTION_PROVIDER, operationId: 'models.list', url: OPENROUTER_SETUP_TEST_URL,
            grantedScopes: ['models:read'], credential: 'catalog-secret',
            policyRequired: true, policy: {
                connections: [{ id: 'models', provider: 'openrouter', operations: ['models.list'], scopes: ['models:read'] }],
                destinations: [{ id: 'models', hosts: ['openrouter.ai'], methods: ['GET'], scopes: ['models:read'] }],
            },
            transport: async ({ maxResponseBytes }) => {
                const raw = JSON.stringify({ data });
                expect(raw.length).toBeGreaterThan(970_000);
                const result = await readBoundedBody(new Response(raw), { maxBytes: maxResponseBytes });
                if (!result.ok) throw new Error(result.message);
                return { status: 200, headers: {}, body: result.text };
            },
        });
        const result = await dispatch();
        expect(result.status).toBe('ok');
        expect(JSON.stringify(result)).toContain('provider/model-487');
        expect(JSON.stringify(result).length).toBeLessThan(256 * 1024);
        Object.assign(data[487]!.top_provider, { apiKey: 'not-for-the-plugin' });
        await expect(dispatch()).resolves.toMatchObject({ status: 'failed', code: 'policy-denied' });
    });

    it('declares mechanisms, callbacks, costs and unsupported features', () => {
        expect(OPENROUTER_CONNECTION_PROVIDER).toMatchObject({
            id: 'openrouter',
            mechanism: 'server',
            credentialHeader: 'authorization',
            credentialPrefix: 'Bearer ',
        });
        expect(OPENROUTER_CONNECTION_PROVIDER.callbackDomains).toEqual([]);
        expect(OPENROUTER_CONNECTION_PROVIDER.externalCost).toContain('your own account');
        expect(OPENROUTER_CONNECTION_PROVIDER.unsupported?.length).toBeGreaterThan(0);
        // Only the declared hosts are reachable; there is no OR3 relay host.
        const hosts = new Set(OPENROUTER_CONNECTION_PROVIDER.operations.map((op) => op.host));
        expect([...hosts]).toEqual(['openrouter.ai']);
    });

    it('keeps the read-only setup test idempotent and the write operation out of setup', () => {
        expect(isTestableOperation(OPENROUTER_CONNECTION_PROVIDER, 'models.list')).toEqual({
            ok: true,
        });
        expect(
            isTestableOperation(OPENROUTER_CONNECTION_PROVIDER, 'chat.completions.create')
        ).toMatchObject({ ok: false });

        const provider = OPENROUTER_CONNECTION_PROVIDER.operations;
        const setupTest = provider.find((op) => op.id === 'models.list');
        expect(setupTest).toMatchObject({ readOnly: true, idempotent: true, method: 'GET' });
    });

    it('passes the successful list call with the host-injected credential', async () => {
        const { transport, requests } = createFakeProviderTransport({
            kind: 'json',
            status: 200,
            body: { data: [{ id: 'openai/gpt-4o-mini' }] },
        });
        const outcome = await dispatchApprovedConnectionOperation({
            provider: OPENROUTER_CONNECTION_PROVIDER,
            operationId: 'models.list',
            url: OPENROUTER_SETUP_TEST_URL,
            grantedScopes: ['models:read'],
            credential: 'sk-or-v1-user-key',
            transport,
        });
        expect(outcome.status).toBe('ok');
        expect(requests[0]!.headers.authorization).toBe('Bearer sk-or-v1-user-key');
        expect(outcome.status === 'ok' ? outcome.response.status : 0).toBe(200);
        // The returned value never contains the credential.
        expect(JSON.stringify(outcome)).not.toContain('sk-or-v1-user-key');
    });

    it('refuses a different destination, scope or method for the real provider', async () => {
        const { transport, requests } = createFakeProviderTransport({
            kind: 'json',
            status: 200,
            body: {},
        });
        for (const attempt of [
            { url: 'https://openrouter.ai.evil.example/api/v1/models', grantedScopes: ['models:read'] },
            { url: 'https://openrouter.ai/api/v1/key', grantedScopes: ['models:read'] },
            { url: 'https://openrouter.ai/api/v1/models', grantedScopes: [] },
        ]) {
            const outcome = await dispatchApprovedConnectionOperation({
                provider: OPENROUTER_CONNECTION_PROVIDER,
                operationId: 'models.list',
                ...attempt,
                credential: 'sk-or-v1-user-key',
                transport,
            });
            expect(outcome.status).toBe('denied');
        }
        const wrongMethod = await dispatchApprovedConnectionOperation({
            provider: OPENROUTER_CONNECTION_PROVIDER,
            operationId: 'models.list',
            url: OPENROUTER_SETUP_TEST_URL,
            method: 'DELETE',
            grantedScopes: ['models:read'],
            credential: 'sk-or-v1-user-key',
            transport,
        });
        expect(wrongMethod).toMatchObject({ status: 'denied' });
        expect(requests).toHaveLength(0);
    });

});
