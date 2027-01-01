import type { H3Event } from 'h3';
import { expect, vi } from 'vitest';
import {
    clearHostActivationsForTests,
    registerHostActivation,
} from '../../../utils/plugins/isolation/activation-registry';
import type { PluginGrantReviewSnapshot } from '~~/shared/plugins/grant-review';

const request = vi.hoisted(() => ({
    config: vi.fn(),
    mutation: vi.fn(),
    requireSession: vi.fn(),
    requireCan: vi.fn(),
    session: vi.fn(),
    body: vi.fn(),
}));

vi.mock('h3', () => ({
    createError: (input: { statusCode?: number; statusMessage?: string; message?: string; data?: unknown }) =>
        Object.assign(new Error(input.statusMessage ?? input.message ?? 'error'), {
            statusCode: input.statusCode,
            data: input.data,
        }),
    defineEventHandler: (handler: unknown) => handler,
}));
vi.mock('#imports', () => ({ useRuntimeConfig: () => request.config() }));
vi.mock('../../../utils/plugins/connections/api-context', () => ({
    requirePluginMutation: request.mutation,
}));
vi.mock('../../../auth/can', () => ({
    requireSession: request.requireSession,
    requireCan: request.requireCan,
}));
vi.mock('../../../auth/session', () => ({ resolveSessionContext: request.session }));
vi.mock('../../../utils/security/limited-json-body', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../../utils/security/limited-json-body')>(),
    readLimitedJsonBody: request.body,
}));

export function resetRequest({
    owner = false,
    config = {},
}: { owner?: boolean; config?: Record<string, unknown> } = {}) {
    clearHostActivationsForTests();
    for (const mock of Object.values(request)) mock.mockReset();
    request.config.mockReturnValue({ auth: { enabled: true }, ...config });
    request.session.mockResolvedValue({
        authenticated: true,
        ...(owner ? { role: 'owner' } : {}),
        user: { id: 'user_1' },
        workspace: { id: 'ws_1' },
    });
    request.body.mockResolvedValue({});
}

export function makeEvent(
    res?: {
        on: (name: string, listener: () => void) => void;
        off: (name: string, listener: () => void) => void;
        writableEnded?: boolean;
    }
): H3Event {
    return { context: {}, node: { req: { headers: {} }, ...(res ? { res } : {}) } } as unknown as H3Event;
}

export const DIGEST = `sha256-${'a'.repeat(64)}`;

export function grants(approved: readonly string[], packageDigest: string | null = DIGEST): PluginGrantReviewSnapshot {
    return {
        requestedGrants: [...approved],
        approvedGrants: [...approved],
        revision: 'g1',
        status: 'current',
        authoritySha256: null,
        packageDigest,
    };
}

export function activate({
    userId = 'user_1',
    packageDigest = DIGEST,
    approved = ['network.http'],
    ttlMs,
}: { userId?: string; packageDigest?: string | null; approved?: string[]; ttlMs?: number } = {}) {
    return registerHostActivation({
        pluginId: 'example.plugin',
        workspaceId: 'ws_1',
        userId,
        packageDigest,
        grants: grants(approved, packageDigest),
        ...(ttlMs === undefined ? {} : { ttlMs }),
    });
}

export async function expectStatus(promise: Promise<unknown>, statusCode: number): Promise<void> {
    await expect(promise).rejects.toMatchObject({ statusCode });
}

export { request };
