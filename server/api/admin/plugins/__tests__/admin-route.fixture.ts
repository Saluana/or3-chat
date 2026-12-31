import type { H3Event } from 'h3';
import { vi } from 'vitest';

export interface AdminRequest {
    admin: object;
    body?: unknown;
    parts?: { name?: string; data: unknown }[] | null;
    query?: Record<string, string>;
    pluginId?: string;
    adminHooks?: { doAction: () => Promise<void> };
}

vi.mock('h3', () => ({
    defineEventHandler: (handler: unknown) => handler,
    createError: (options: { statusCode: number; statusMessage?: string; data?: unknown }) =>
        Object.assign(new Error(options.statusMessage ?? 'error'), options),
    readBody: async (event: H3Event) => event.context.body,
    readMultipartFormData: async (event: H3Event) => event.context.parts,
    getQuery: (event: H3Event) => event.context.query,
    getRouterParam: (event: H3Event, key: string) => event.context.params?.[key],
}));

vi.mock('../../../../admin/api', () => ({
    requireAdminApiContext: async (event: H3Event) => event.context.testAdmin,
}));
vi.mock('../../../../admin/stores/registry', () => ({
    getWorkspaceSettingsStore: () => ({}),
}));

// Keep the inputs on each request so consecutive calls can target distinct sessions.
export function adminEvent({ admin, pluginId, ...context }: AdminRequest): H3Event {
    return {
        context: { ...context, testAdmin: admin, params: { pluginId } },
        node: { req: { socket: { remoteAddress: '127.0.0.1' }, headers: {} } },
    } as unknown as H3Event;
}

export function samplePackageEvent(body: unknown, doAction: () => Promise<void> = async () => undefined) {
    return adminEvent({
        admin: {
            principal: { kind: 'super_admin', username: 'admin' },
            session: { workspace: { id: 'ws-1' }, user: { id: 'admin' } },
        },
        pluginId: 'or3.sample-utility',
        body,
        adminHooks: { doAction },
    });
}
