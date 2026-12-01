import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { H3Event } from 'h3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BillingService } from '../runtime/server/service';
import { BillingStore } from '../runtime/server/store';
import { installBillingService } from '../runtime/server/runtime';
import handler from '../runtime/server/routes/admin-free-connectors';

const ports = vi.hoisted(() => ({ body: vi.fn(), admin: vi.fn() }));
vi.mock('h3', async original => ({
    ...await original<typeof import('h3')>(),
    defineEventHandler: (handle: unknown) => handle,
    setResponseHeader: vi.fn(),
}));
vi.mock('~~/server/admin/customers', () => ({ requireSupportAdmin: ports.admin }));
vi.mock('~~/server/admin/auth/rate-limit', () => ({ enforceGenericAdminRateLimit: vi.fn() }));
vi.mock('~~/server/utils/security/limited-json-body', () => ({ readLimitedJsonBody: ports.body }));

describe('hosted-billing Free Local Connectors policy', () => {
    let directory: string;
    let store: BillingStore;
    let uninstall: () => void;
    const event = (method: string) => ({ method }) as H3Event;
    const read = () => handler(event('GET'));
    const save = (override: unknown, previousOverride: boolean | null) => {
        ports.body.mockResolvedValue({ override, previousOverride });
        return handler(event('POST'));
    };
    function open() {
        store = new BillingStore(join(directory, 'billing.sqlite'));
        uninstall = installBillingService({ store } as BillingService);
    }
    beforeEach(() => {
        vi.stubEnv('OR3_BILLING_FREE_CONNECTORS_ENABLED', undefined);
        ports.admin.mockResolvedValue('staging-admin');
        directory = mkdtempSync(join(tmpdir(), 'or3-free-connector-policy-'));
        open();
    });
    afterEach(() => {
        uninstall();
        store.close();
        rmSync(directory, { recursive: true, force: true });
        vi.unstubAllEnvs();
        vi.resetAllMocks();
    });

    // A persisted false must override an enabled deployment default, not be
    // lost to truthiness or on restart. Following default again must restore it.
    it('uses the runtime default, persists an explicit choice, and can return to default', async () => {
        await expect(read()).resolves.toEqual({ enabled: false, deploymentDefault: false, override: null });
        vi.stubEnv('OR3_BILLING_FREE_CONNECTORS_ENABLED', 'true');
        await expect(read()).resolves.toEqual({ enabled: true, deploymentDefault: true, override: null });
        await expect(save(false, null)).resolves.toEqual({ enabled: false, deploymentDefault: true, override: false });
        uninstall();
        store.close();
        open();
        await expect(read()).resolves.toEqual({ enabled: false, deploymentDefault: true, override: false });
        await expect(save(null, false)).resolves.toEqual({ enabled: true, deploymentDefault: true, override: null });
    });

    // A stale opposite write cannot overwrite an administrator's choice, while
    // retries after an ambiguous success must not create a duplicate audit row.
    it('rejects stale or invalid changes and audits a retried mutation once', async () => {
        await expect(save(true, null)).resolves.toMatchObject({ override: true });
        await expect(save(true, null)).resolves.toMatchObject({ override: true });
        await expect(save(false, null)).rejects.toMatchObject({ statusCode: 409 });
        await expect(save('false', true)).rejects.toMatchObject({ statusCode: 400 });
        await expect(read()).resolves.toMatchObject({ override: true });
        expect(store.recentActions({ limit: 10, kind: 'free_connectors_policy' })).toMatchObject([
            { actor: 'staging-admin', before: { override: null }, after: { override: true } },
        ]);
    });
});
