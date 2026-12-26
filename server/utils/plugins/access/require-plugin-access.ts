import type { H3Event } from 'h3';
import { createError } from 'h3';
import type { SessionContext } from '~/core/hooks/hook-types';
import {
    evaluatePluginGate,
    mergePluginGatePolicy,
    type PluginGateDecision,
    type PluginGatePolicy,
} from '~~/shared/plugins/access-policy';
import { resolveSessionContext } from '../../../auth/session';
import { resolveEntitlements } from '../../../auth/entitlements/registry';
import { listInstalledExtensions } from '../../../admin/extensions/extension-manager';
import {
    getEnabledPlugins,
    getPluginSettings,
    readPluginAccessPolicy,
} from '../../../admin/plugins/workspace-plugin-store';
import { getWorkspaceSettingsStore } from '../../../admin/stores/registry';
import { resolveShopAccess } from '../../../shop/access';

export interface PluginAccessContext {
    pluginId: string;
    action?: string;
    /**
     * Host-resolved extension metadata for package runtimes that do not live in
     * the legacy extension inventory. Supplying this opts into the same
     * workspace enabled-list and manifest-default checks as V1 extensions.
     */
    extension?: {
        access?: PluginGatePolicy | null;
    };
}

export interface PluginAccessCheckResult {
    session: SessionContext;
    decision: PluginGateDecision;
    /** When access depends on the person's plan, the time it ends. */
    planEndsAt?: number;
}

interface PluginManifestAccess {
    exists: boolean;
    defaults: PluginGatePolicy | null;
}

async function getPluginManifestAccess(
    event: H3Event,
    pluginId: string
): Promise<PluginManifestAccess> {
    const cacheKey = '__or3_plugin_defaults_manifest';
    let inventory = event.context[cacheKey] as Promise<Map<string, PluginManifestAccess>> | undefined;
    if (!inventory) {
        inventory = listInstalledExtensions().then(installed => new Map(
            installed.filter(entry => entry.kind === 'plugin').map(entry => [
                entry.id,
                { exists: true, defaults: (entry.access ?? null) as PluginGatePolicy | null },
            ])
        ));
        event.context[cacheKey] = inventory;
    }
    const map = await inventory;
    return map.get(pluginId) ?? { exists: false, defaults: null };
}

export async function checkPluginAccess(
    event: H3Event,
    context: PluginAccessContext,
    overrides?: {
        session?: SessionContext;
        readEntitlements?: () => Promise<readonly string[]>;
        enabledPluginIds?: readonly string[];
    },
): Promise<PluginAccessCheckResult> {
    const session = overrides?.session ?? await resolveSessionContext(event);
    const workspaceId = session.workspace?.id;
    const manifestAccess = context.extension
        ? {
              exists: true,
              defaults: context.extension.access ?? null,
          }
        : await getPluginManifestAccess(event, context.pluginId);

    let pluginEnabled = true;
    let adminPolicy: PluginGatePolicy | null = null;

    if (workspaceId) {
        const settingsStore = getWorkspaceSettingsStore(event);
        if (manifestAccess.exists) {
            const enabledCacheKey = `__or3_plugin_access_enabled_${workspaceId}`;
            const enabledRequest = overrides?.enabledPluginIds ?? (
                event.context[enabledCacheKey] ??= getEnabledPlugins(settingsStore, workspaceId)
            ) as Promise<string[]>;
            const [enabled, settings] = await Promise.all([
                enabledRequest,
                getPluginSettings(settingsStore, workspaceId, context.pluginId),
            ]);
            pluginEnabled = enabled.includes(context.pluginId);
            adminPolicy = readPluginAccessPolicy(settings);
        } else {
            // Built-in/non-extension plugin ids are not controlled by the
            // workspace enabled-plugins list.
            const settings = await getPluginSettings(
                settingsStore,
                workspaceId,
                context.pluginId
            );
            adminPolicy = readPluginAccessPolicy(settings);
        }
    }

    const effectivePolicy = mergePluginGatePolicy(
        manifestAccess.defaults,
        adminPolicy
    );
    const entitlements = overrides?.readEntitlements
        ? effectivePolicy.requiredEntitlements.length ? await overrides.readEntitlements() : []
        : await resolveEntitlements(event, session);

    const decision = evaluatePluginGate({
        policy: effectivePolicy,
        session: {
            authenticated: session.authenticated,
            role: session.role,
        },
        entitlements: [...entitlements],
        pluginEnabled,
    });
    if (!decision.allowed) return { session, decision };

    // After entitlements, which is where a hosted site starts a new person's trial.
    const shop = await resolveShopAccess(event, context.pluginId, session.user?.id ?? null);
    if (shop.access === 'allowed') {
        return { session, decision, ...(shop.planEndsAt === null ? {} : { planEndsAt: shop.planEndsAt }) };
    }
    const reason = shop.access === 'plan-required' ? 'plan-required' : 'shop-unavailable';
    return { session, decision: { ...decision, allowed: false, reasons: [reason] } };
}

export async function requirePluginAccess(
    event: H3Event,
    context: PluginAccessContext
): Promise<PluginAccessCheckResult> {
    const result = await checkPluginAccess(event, context);
    if (result.decision.allowed) {
        return result;
    }

    const reason = result.decision.reasons[0] ?? 'forbidden';
    const unauthenticated = result.decision.reasons.includes('unauthenticated');
    throw createError({
        statusCode: unauthenticated ? 401 : 403,
        statusMessage: unauthenticated ? 'Unauthorized' : 'Forbidden',
        data: {
            pluginId: context.pluginId,
            action: context.action,
            reason,
            reasons: result.decision.reasons,
        },
    });
}
