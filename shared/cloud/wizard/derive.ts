/**
 * @module shared/cloud/wizard/derive
 *
 * Purpose:
 * Maps `WizardAnswers` (camelCase) to `.env` key/value pairs (snake_case),
 * Convex backend env vars, and provider module IDs. This is the single
 * source of truth for answer-to-output transformation.
 *
 * Responsibilities:
 * - `deriveEnvFromAnswers()`: full derivation of env, convexEnv, and providerModules
 * - `deriveProviderModules()`: resolves selected providers to Nuxt module IDs
 * - `deriveWizardOwnedEnvUpdates()`: filters derived env to wizard-owned keys only
 *
 * Non-responsibilities:
 * - Validation (see validation.ts)
 * - File writing (see apply.ts)
 *
 * Constraints:
 * - Provider-scoped env vars are only emitted when the corresponding
 *   provider is actually selected (e.g. SQLite vars only when
 *   `syncProvider === 'sqlite'`).
 * - Convex backend env vars (`CLERK_ISSUER_URL`, `OR3_ADMIN_JWT_SECRET`)
 *   are only emitted for Clerk + Convex combinations.
 * - Local provider IDs are excluded from module ID generation.
 * - Both legacy and current env var names are emitted where aliases exist
 *   (e.g. `AUTH_PROVIDER` and `OR3_AUTH_PROVIDER`) for forward compatibility.
 *
 * @see WIZARD_OWNED_ENV_KEYS for the env var whitelist
 * @see deriveProviderModules for module ID resolution rules
 */
import { WIZARD_OWNED_ENV_KEYS } from './catalog';
import { writeWizardEnvGroup } from './env-fields';
import {
    providerIdToModuleId,
} from '../provider-compatibility';
import { resolveEffectiveConnectProvider } from './connect-provider';
import {
    hasSelfHostedConvexInputs,
    normalizeSelfHostedConvexInputs,
} from './convex-self-hosted';
import { usesConvexProvider, usesSqliteProvider } from './provider-usage';
import type { WizardAnswers } from './types';

function csv(value: string[] | undefined): string | undefined {
    if (!value || value.length === 0) return undefined;
    return value.join(',');
}

function setEnv(
    env: Record<string, string>,
    key: string,
    value: string | undefined
) {
    if (value === undefined || value === '') return;
    env[key] = value;
}

function usesInsecureHttp(urlValue: string | undefined): boolean {
    if (!urlValue) return false;
    try {
        return new URL(urlValue).protocol === 'http:';
    } catch {
        return false;
    }
}

/**
 * Resolves selected provider IDs to Nuxt module paths.
 *
 * Behavior:
 * - Includes the auth workspace store even when sync transfer is disabled.
 * - Collects other provider IDs based on enable flags.
 * - Filters out local/non-package IDs (see `LOCAL_PROVIDER_IDS`).
 * - Maps each remaining ID to `or3-provider-${id}/nuxt`.
 * - Returns a sorted, deduplicated array.
 *
 * @example
 * ```ts
 * deriveProviderModules({ authProvider: 'basic-auth', syncProvider: 'sqlite', storageProvider: 'fs', ... })
 * // => ['or3-provider-basic-auth/nuxt', 'or3-provider-fs/nuxt', 'or3-provider-sqlite/nuxt']
 * ```
 */
export function deriveProviderModules(answers: WizardAnswers): string[] {
    const providerIds = new Set<string>();
    if (answers.ssrAuthEnabled) providerIds.add(answers.authProvider);
    if (answers.ssrAuthEnabled) {
        // Account provisioning requires this workspace store independently of sync transfer.
        providerIds.add(answers.syncProvider);
    }
    if (answers.ssrAuthEnabled && answers.storageEnabled) {
        providerIds.add(answers.storageProvider);
    }
    if (answers.ssrAuthEnabled && answers.connectEnabled) {
        providerIds.add(resolveEffectiveConnectProvider(answers));
    }
    if (answers.ssrAuthEnabled && answers.limitsEnabled && answers.limitsStorageProvider) {
        providerIds.add(answers.limitsStorageProvider);
    }

    return Array.from(providerIds)
        .map((providerId) => providerId.trim())
        .filter((providerId) => providerId.length > 0)
        .map(providerIdToModuleId)
        .filter((moduleId): moduleId is string => moduleId !== null)
        .sort();
}

/**
 * Transforms a complete `WizardAnswers` into the three output artifacts:
 *
 * - `env`: key/value pairs for the OR3 `.env` file
 * - `convexEnv`: key/value pairs to set via `bunx convex env set` (Clerk + Convex only)
 * - `providerModules`: Nuxt module IDs for `or3.providers.generated.json`
 *
 * Constraints:
 * - Only non-empty values are included (`setEnv` skips undefined/empty).
 * - Provider-scoped blocks are gated by provider selection.
 * - Boolean values are serialized as `'true'`/`'false'`.
 * - Arrays are serialized as comma-separated strings.
 */
export function deriveEnvFromAnswers(answers: WizardAnswers): {
    env: Record<string, string>;
    convexEnv: Record<string, string>;
    providerModules: string[];
} {
    const env: Record<string, string> = {};
    const convexEnv: Record<string, string> = {};

    writeWizardEnvGroup(env, 'auth', answers);

    // Managed-style Docker deployments get the same closed defaults as the
    // @or3/cloud operator: invite-only registration and no source-extension
    // install/rebuild in the immutable image. Source targets stay configurable.
    const isManagedDocker =
        answers.deploymentTarget === 'docker' && Boolean(answers.ssrAuthEnabled);
    if (isManagedDocker) {
        setEnv(env, 'OR3_AUTH_REGISTRATION_MODE', 'invite_only');
        setEnv(env, 'OR3_AUTH_AUTO_PROVISION', 'false');
        setEnv(env, 'OR3_PLUGIN_ZIP_INSTALL_ENABLED', 'false');
        setEnv(env, 'OR3_ADMIN_ALLOW_REBUILD', 'false');
    }

    writeWizardEnvGroup(env, 'sync', answers);
    writeWizardEnvGroup(env, 'connectEnabled', answers, { connectEnabled: answers.ssrAuthEnabled && answers.connectEnabled });
    if (answers.ssrAuthEnabled && answers.connectEnabled) {
        writeWizardEnvGroup(env, 'connect', answers, { connectProvider: resolveEffectiveConnectProvider(answers) });
        if (answers.connectRelayProvider === 'cloudflare') writeWizardEnvGroup(env, 'cloudflare', answers);
    }
    writeWizardEnvGroup(env, 'storage', answers);
    writeWizardEnvGroup(env, 'branding', answers);
    writeWizardEnvGroup(env, 'features', answers);
    writeWizardEnvGroup(env, 'openRouter', answers);
    writeWizardEnvGroup(env, 'limits', answers);

    const publicDockerDomain =
        answers.deploymentTarget === 'docker' &&
        answers.dockerExposure === 'public'
            ? answers.publicDomain?.trim()
            : undefined;
    setEnv(env, 'OR3_PUBLIC_DOMAIN', publicDockerDomain);
    setEnv(
        env,
        'OR3_ALLOWED_ORIGINS',
        publicDockerDomain
            ? `https://${publicDockerDomain}`
            : csv(answers.allowedOrigins)
    );
    writeWizardEnvGroup(env, 'security', answers, {
        forceHttps: publicDockerDomain ? true : answers.forceHttps,
        strictConfig: answers.strictConfig || answers.deploymentTarget === 'prod-build' || Boolean(publicDockerDomain),
        trustProxy: publicDockerDomain ? true : answers.trustProxy,
    });
    setEnv(env, 'OR3_FORWARDED_FOR_HEADER', answers.forwardedForHeader);

    if (answers.ssrAuthEnabled) writeWizardEnvGroup(env, 'admin', answers);
    if (answers.authProvider === 'basic-auth') {
        writeWizardEnvGroup(env, 'basicAuth', answers, {
            basicAuthRefreshSecret: answers.basicAuthRefreshSecret || answers.basicAuthJwtSecret,
        });
        setEnv(env, 'OR3_AUTH_INVITE_TOKEN_SECRET', answers.basicAuthInviteTokenSecret);
    }
    if (answers.authProvider === 'clerk') writeWizardEnvGroup(env, 'clerk', answers);

    if (usesSqliteProvider(answers)) {
        writeWizardEnvGroup(env, 'sqliteDriver', answers);
        const driver = answers.sqliteDriver;
        if (driver === 'better-sqlite3' || driver === 'bun') writeWizardEnvGroup(env, 'sqliteLocal', answers);
        else if (driver === 'turso') writeWizardEnvGroup(env, 'sqliteTurso', answers);
        else writeWizardEnvGroup(env, 'sqliteD1', answers);
    }

    const usesConvex = usesConvexProvider(answers);
    if (usesConvex) {
        const selfHosted = normalizeSelfHostedConvexInputs(answers);
        setEnv(env, 'VITE_CONVEX_URL', selfHosted.url ?? answers.convexUrl);
        if (usesInsecureHttp(answers.convexUrl)) {
            setEnv(env, 'OR3_CONVEX_ALLOW_INSECURE_HTTP', 'true');
        }
        if (hasSelfHostedConvexInputs(selfHosted)) {
            setEnv(env, 'CONVEX_SELF_HOSTED_URL', selfHosted.url);
        }
        setEnv(
            env,
            'CONVEX_SELF_HOSTED_ADMIN_KEY',
            selfHosted.adminKey
        );
        setEnv(
            env,
            'VITE_CONVEX_SITE_URL',
            selfHosted.siteUrl
        );
    }

    if (answers.storageProvider === 'fs') writeWizardEnvGroup(env, 'fs', answers);
    if (answers.storageProvider === 's3') writeWizardEnvGroup(env, 's3', answers);
    if (answers.authProvider === 'clerk' && usesConvex) writeWizardEnvGroup(convexEnv, 'convexBackend', answers);

    const providerModules = deriveProviderModules(answers);
    return { env, convexEnv, providerModules };
}

/**
 * Returns `.env.local` overrides for local-dev self-hosted Convex flows.
 *
 * Behavior:
 * - Ensures Convex CLI sees self-hosted credentials without requiring `convex dev`.
 * - Removes `CONVEX_DEPLOYMENT` to avoid mixed-mode conflicts.
 */
export function deriveLocalDevConvexEnvLocalUpdates(
    answers: WizardAnswers
): Record<string, string | null> {
    const usesConvex = usesConvexProvider(answers);
    const selfHosted = normalizeSelfHostedConvexInputs(answers);

    if (
        answers.deploymentTarget !== 'local-dev' ||
        !usesConvex ||
        !hasSelfHostedConvexInputs(selfHosted)
    ) {
        return {};
    }

    return {
        CONVEX_SELF_HOSTED_URL: selfHosted.url,
        CONVEX_SELF_HOSTED_ADMIN_KEY: selfHosted.adminKey,
        VITE_CONVEX_URL: selfHosted.url,
        VITE_CONVEX_SITE_URL: selfHosted.siteUrl ?? null,
        OR3_CONVEX_ALLOW_INSECURE_HTTP: usesInsecureHttp(answers.convexUrl) ? 'true' : null,
        CONVEX_DEPLOYMENT: null,
    };
}

/**
 * Filters a derived env map to only wizard-owned keys.
 * Keys present in `WIZARD_OWNED_ENV_KEYS` but absent from the env map
 * are set to `null`, indicating they should be removed from the env file.
 * This ensures non-destructive merge behavior.
 */
export function deriveWizardOwnedEnvUpdates(
    env: Record<string, string>
): Record<string, string | null> {
    const updates: Record<string, string | null> = {};
    for (const key of WIZARD_OWNED_ENV_KEYS) {
        updates[key] = env[key] ?? null;
    }
    return updates;
}
