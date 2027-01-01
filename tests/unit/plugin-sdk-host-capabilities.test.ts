import { describe, expect, it } from 'vitest'
import {
    HOST_CAPABILITY_METHODS,
    completeWithHostModel,
    listHostModels,
    type HostCall,
} from '../../packages/plugin-sdk/src/host-capabilities'

/**
 * Phase 9 (R8.AC5, R20.AC1): the SDK's typed view of the host AI surface. The
 * host owns the provider credential, the allowlist and the prices; the plugin
 * receives a disclosure and a governed completion, and every refusal keeps its
 * meaning instead of becoming a silent empty result.
 */
describe('plugin SDK host capabilities', () => {
    function fakeCall(
        responses: Record<string, { ok: true; result: unknown } | { ok: false; code: string; message: string }>,
    ) {
        const calls: Parameters<HostCall>[] = []
        const call: HostCall = async (...args) => {
            calls.push(args)
            const [method] = args
            return (responses[method] ?? { ok: false, code: 'unavailable', message: 'no route' }) as never
        }
        return { call, calls }
    }

    it('returns the approved catalog with its disclosed prices and limits', async () => {
        const models = [
            { id: 'vendor/alpha', label: 'alpha', priced: true, promptPerMillion: 3, completionPerMillion: 15 },
            { id: 'vendor/beta', label: 'beta', priced: false, promptPerMillion: null, completionPerMillion: null },
        ]
        const limits = { maxOutputTokens: 2048, spendLimitUsd: 0.5, maxConcurrentCalls: 4, deadlineMs: 30_000 }
        const { call, calls } = fakeCall({
            [HOST_CAPABILITY_METHODS.models]: {
                ok: true,
                result: {
                    configured: true,
                    models: [models[0], { label: 'Missing id', priced: true }, models[1]],
                    limits,
                },
            },
        })
        const result = await listHostModels(call)
        expect(result).toEqual({ ok: true, value: { configured: true, models, limits } })
        expect(calls).toEqual([['ai.models']])
    })

    it('reports an unconfigured host instead of inventing models', async () => {
        const { call } = fakeCall({
            [HOST_CAPABILITY_METHODS.models]: {
                ok: true,
                result: { configured: false, models: [], limits: { spendLimitUsd: Infinity, deadlineMs: '10' } },
            },
        })
        const result = await listHostModels(call)
        expect(result).toEqual({
            ok: true,
            value: {
                configured: false,
                models: [],
                limits: { maxOutputTokens: 0, spendLimitUsd: 0, maxConcurrentCalls: 0, deadlineMs: 0 },
            },
        })
    })

    it('completes on a host model and preserves attribution usage', async () => {
        const { call, calls } = fakeCall({
            [HOST_CAPABILITY_METHODS.complete]: {
                ok: true,
                result: {
                    text: 'Hello',
                    model: 'vendor/alpha',
                    usage: { promptTokens: 10, completionTokens: 5, spendUsd: 0.00012 },
                },
            },
        })
        const result = await completeWithHostModel(call, { model: 'vendor/alpha', prompt: 'Hi', maxOutputTokens: 64 })
        expect(result).toEqual({
            ok: true,
            value: {
                text: 'Hello',
                model: 'vendor/alpha',
                usage: { promptTokens: 10, completionTokens: 5, spendUsd: 0.00012 },
            },
        })
        expect(calls).toEqual([['ai.complete', { model: 'vendor/alpha', prompt: 'Hi', maxOutputTokens: 64 }]])
    })

    it('maps every structured host refusal to its own SDK error, never all to permission-denied', async () => {
        const cases: ReadonlyArray<[string, string, boolean]> = [
            ['permission-denied', 'permission-denied', false],
            ['policy-denied', 'permission-denied', false],
            ['invalid-input', 'invalid-input', false],
            ['not-found', 'not-found', false],
            ['conflict', 'conflict', false],
            ['internal', 'internal', false],
            ['budget-exceeded', 'quota-exceeded', false],
            ['rate-limit', 'quota-exceeded', true],
            ['deadline-exceeded', 'timeout', true],
            ['cancelled', 'aborted', false],
            ['network-failure', 'network-error', true],
            ['unavailable', 'host-unavailable', true],
        ]
        for (const [hostCode, sdkCode, retryable] of cases) {
            const { call } = fakeCall({
                [HOST_CAPABILITY_METHODS.complete]: { ok: false, code: hostCode, message: hostCode },
            })
            const refused = await completeWithHostModel(call, { model: 'vendor/alpha', prompt: 'Hi' })
            expect(refused, hostCode).toEqual({
                ok: false,
                error: { code: sdkCode, retryable, message: hostCode },
            })
        }
    })

    it('maps an unrecognized host code to internal rather than a permission problem', async () => {
        const { call } = fakeCall({
            [HOST_CAPABILITY_METHODS.models]: { ok: false, code: 'who-knows', message: 'odd' },
        })
        const result = await listHostModels(call)
        expect(result).toEqual({ ok: false, error: { code: 'internal', message: 'odd', retryable: false } })
    })

    it.each([
        { text: 'Hello', usage: { spendUsd: 0 } },
        { model: 'vendor/alpha', usage: { spendUsd: 0 } },
        { text: 'Hello', model: 'vendor/alpha' },
        { text: 'Hello', model: 'vendor/alpha', usage: { spendUsd: '0' } },
    ])('refuses an unusable completion %j', async (completion) => {
        const { call } = fakeCall({
            [HOST_CAPABILITY_METHODS.complete]: { ok: true, result: completion },
        })
        const result = await completeWithHostModel(call, { model: 'vendor/alpha', prompt: 'Hi' })
        expect(result).toMatchObject({ ok: false, error: { code: 'internal', retryable: false } })
    })
})
