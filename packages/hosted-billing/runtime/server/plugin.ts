import { createHmac } from 'node:crypto';
import { registerBillingClosure } from '~~/server/utils/account-deletion/billing';
import { isAccountClosed } from '~~/server/utils/account-deletion/registry';
import { defineNitroPlugin } from 'nitropack/runtime';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Stripe from 'stripe';
import { getEntitlementResolver, registerEntitlementResolver } from '~~/server/auth/entitlements/registry';
import { can } from '~~/server/auth/can';
import { freeConnectorsDefault, readBillingConfig } from './config';
import { BillingStore } from './store';
import { BillingService } from './service';
import { installAccountQuota, installBillingService } from './runtime';
import { AccountStorageQuota } from './quota';
import { registerStorageGatewayDecorator } from '~~/server/storage/gateway/registry';
import { registerCloudAccessPolicy } from '~~/server/cloud/access';
import { ensureTrial } from './trial';
import { useRuntimeConfig } from '#imports';
import { installGateway } from '~~/server/remote-access/websocket';
import { RemoteDirectory } from '~~/server/remote-access/directory';
import { installRemoteDirectory } from '~~/server/remote-access/runtime';
import { evaluateAccess, pauseActive } from './entitlement';
import { requireStorageWorkspaceAccess } from '~~/server/utils/storage/workspace-access';
import type { CloudAccess } from '~~/shared/cloud/access';

export default defineNitroPlugin(app => {
    if (import.meta.prerender) return;
    const config = readBillingConfig();
    mkdirSync(dirname(config.databasePath), { recursive: true, mode: 0o700 });
    const store = new BillingStore(config.databasePath);
    const quota = new AccountStorageQuota(config.syncDatabasePath, store);
    const service = new BillingService(store, new Stripe(config.secretKey, { timeout: 15_000, maxNetworkRetries: 1 }), config, userId => quota.usedBytes(userId));
    const uninstall = installBillingService(service);
    const configRuntime = useRuntimeConfig();
    const remoteOrigin = String(configRuntime.public.remoteAccessOrigin ?? '');
    if (remoteOrigin && (remoteOrigin !== config.baseUrl || !remoteOrigin.startsWith('https://') || new URL(remoteOrigin).port)) {
        throw new Error('Set the remote access origin to the billing HTTPS origin without a port or trailing slash.');
    }
    const remote = remoteOrigin ? new RemoteDirectory(
        store.db, remoteOrigin,
        import.meta._websocket === true && process.env.OR3_REMOTE_ACCESS_SHARED_STAGING === 'true',
        (userId, now) => {
            if (isAccountClosed(userId)) return 0;
            const account = store.findAccount(userId);
            if (!account) return 0;
            const { access } = evaluateAccess(account, store.accountSettings(account), now, store.support(userId));
            return access.allowed && (access.source === 'paid' || access.source === 'renewal_grace')
                ? access.expiresAt ?? 0 : 0;
        },
    ) : undefined;
    const releaseDirectory = remote && installRemoteDirectory(remote);
    if (remote?.shared) installGateway(app, remote, configRuntime.security.proxy);
    else if (import.meta._websocket) {
        // A staging artifact with its runtime gate off must reject upgrades.
        app.h3App.websocket.hooks = { upgrade: () => new Response(null, { status: 404 }) };
    }
    const identity = store.db.prepare("SELECT value FROM billing_private_settings WHERE name='trial_hash_key'").get() as { value: string };
    // Pin the exact Stripe authority too. Key rotation during a closure
    // requires operator review instead of treating a new account as empty.
    const binding = createHmac('sha256', identity.value)
        .update('account-closure-v1:').update(config.secretKey).digest('hex');
    const releaseClosure = registerBillingClosure(userId => service.closeAccount(userId), binding);
    const uninstallQuota = installAccountQuota(quota);
    const unavailable: CloudAccess = { enabled: false, expiresAt: 0 };
    const releaseAccess = registerCloudAccessPolicy(async (event, session) => {
        if (!session.authenticated || !session.user || isAccountClosed(session.user.id)) return unavailable;
        const workspaceId = session.workspace?.id;
        const owner = workspaceId ? quota.workspaceOwner(workspaceId) : null;
        if (workspaceId && !owner) return unavailable;
        const borrowed = owner !== null && owner !== session.user.id;
        if (borrowed && workspaceId) {
            // A stale or invalid membership must not inherit a different account's plan.
            try { await requireStorageWorkspaceAccess(event, session, workspaceId); }
            catch { return unavailable; }
        } else {
            ensureTrial(event, session, store);
        }
        const account = borrowed ? store.findAccount(owner) : null;
        if (borrowed && !account) return unavailable;
        const status = account ? store.describe(account) : store.status(session.user.id);
        if (borrowed && (!status.allowed || status.state !== 'active')) return unavailable;
        const personal = borrowed ? store.findAccount(session.user.id) : null;
        return {
            enabled: status.allowed,
            expiresAt: status.accessExpiresAt ?? (status.state === 'active' ? status.paidUntil : status.trialEndsAt),
            ...(borrowed && !(personal && store.describe(personal).allowed) ? { backgroundAllowed: false as const } : {}),
        };
    }, {
        requirePersonalAiCredentials: true,
        personalPlan: userId => {
            if (isAccountClosed(userId)) return { current: false, endsAt: null, entitlements: [] };
            const account = store.findAccount(userId);
            const status = account && store.describe(account);
            return {
                current: status?.allowed === true,
                endsAt: status?.allowed ? status.accessExpiresAt ?? null : null,
                entitlements: [...(status?.allowed ? ['hosted-access'] : []), ...(status?.state === 'active' ? ['paid'] : [])],
            };
        },
        deviceConnectors: (event, session) => {
            if (!session.user?.id || !session.workspace?.id ||
                !can(session, 'workspace.write', { kind: 'workspace', id: session.workspace.id }).allowed ||
                !(store.freeConnectorsOverride() ?? freeConnectorsDefault())) return false;
            ensureTrial(event, session, store);
            const status = store.status(session.user.id);
            return !status.allowed && status.state !== 'review' && status.state !== 'paused';
        },
        backgroundAdmission: (_event, session) => {
            const owner = session.workspace?.id ? quota.workspaceOwner(session.workspace.id) : null;
            if (!owner) return 'The workspace owner could not be confirmed. Try again later.';
            return pauseActive(store.support(owner)?.jobPause, Date.now())
                ? 'New background jobs are paused for this account. Contact support. Foreground chat is still available.' : null;
        },
    });
    const undecorate = registerStorageGatewayDecorator(adapter => quota.decorate(adapter));
    const previous = getEntitlementResolver('sqlite') ?? getEntitlementResolver('default');
    const unregister = registerEntitlementResolver('sqlite', async input => {
        const existing = await previous?.(input) ?? [];
        ensureTrial(input.event, input.session, store);
        const status = store.status(input.session.user!.id);
        return [...existing, ...(status.allowed ? ['hosted-access'] : []), ...(status.state === 'active' ? ['paid'] : [])];
    });
    app.hooks.hook('close', () => {
        releaseClosure();
        releaseAccess();
        undecorate();
        quota.close();
        unregister();
        if (releaseDirectory) releaseDirectory();
        uninstall();
        uninstallQuota();
        store.close();
    });
});
