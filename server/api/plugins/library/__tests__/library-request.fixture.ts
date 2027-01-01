import { vi } from 'vitest';

const library = vi.hoisted(() => ({
    siteAdmin: vi.fn(),
    guard: vi.fn(),
    session: vi.fn(),
    header: vi.fn(),
    status: vi.fn(),
}));

vi.mock('../../../../admin/api', () => ({ requireAdminApiContext: library.siteAdmin }));
vi.mock('../../../../utils/security/cloud-mutation', () => ({ requireCloudMutation: library.guard }));
vi.mock('../../../../auth/session', () => ({ resolveSessionContext: library.session }));
vi.mock('h3', async (importOriginal) => ({
    // Real h3 readers are kept so proxy/host resolution behaves as in production;
    // only the request-scoped writers and the error factory are observable.
    ...(await importOriginal<typeof import('h3')>()),
    defineEventHandler: (handler: unknown) => handler,
    createError: (input: Record<string, unknown>) =>
        Object.assign(new Error(String(input.statusMessage ?? 'error')), input),
    setResponseHeader: library.header,
    setResponseStatus: library.status,
}));

export function resetLibraryRequest() {
    for (const mock of Object.values(library)) mock.mockReset();
}

export { library };
