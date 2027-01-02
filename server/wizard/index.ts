/**
 * @module server/wizard/index
 *
 * Thin Nitro-side wrapper around `Or3CloudWizardApi` used by the web wizard.
 */
import {
    createError,
    getCookie,
    getHeader,
    getQuery,
    setHeader,
    type H3Event,
} from 'h3';
import { spawn as crossSpawn } from 'cross-spawn';
import { lookup } from 'node:dns/promises';
import { Socket } from 'node:net';
import { Or3CloudWizardApi } from '../../shared/cloud/wizard/api';
import { redactWizardEnvironment } from '../../shared/cloud/wizard/validation';
import { createDefaultAnswers } from '../../shared/cloud/wizard/catalog';
import {
    createDependencyInstallPlan,
    executeDependencyInstallPlan,
    parseInstallPackageManager,
} from '../../shared/cloud/wizard/install-plan';
import { createCleanWizardDeployEnv } from '../../shared/cloud/wizard/runtime-env';
import { usesConvexProvider } from '../../shared/cloud/wizard/provider-usage';
import {
    parsePackageManager,
    runScriptCommand,
    type PackageManager,
} from '../../shared/cloud/wizard/package-manager';
import {
    captureWizardRollbackSnapshots,
    restoreWizardRollbackSnapshots,
} from '../../shared/cloud/wizard/deploy-rollback';
import { applyConvexEnv } from '../../shared/cloud/wizard/deploy';
import { waitForHttpReady } from '../../shared/cloud/wizard/dev-server';
import { formatStartCommand, startCommand } from '../../shared/cloud/wizard/next-steps';
import type {
    WizardAnswers,
    WizardApplyResult,
    WizardDeployResult,
    WizardSession,
    WizardValidationResult,
} from '../../shared/cloud/wizard/types';

const WEB_WIZARD_API_KEY = Symbol.for('or3.web-wizard.api');

type WizardGlobal = typeof globalThis & {
    [WEB_WIZARD_API_KEY]?: Or3CloudWizardApi;
};

type DeployOptions = {
    dryRun?: boolean;
    createBackup?: boolean;
    strict?: boolean;
    skipDeploy?: boolean;
    installDependencies?: boolean;
    packageManager?: string;
};

export type WizardDeployResponse = {
    ok: boolean;
    validation: WizardValidationResult;
    applyResult?: WizardApplyResult;
    deployResult?: WizardDeployResult;
};

function toStringOrUndefined(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function toBoolean(value: unknown, fallback: boolean): boolean {
    if (typeof value === 'boolean') return value;
    return fallback;
}

/** Saving settings is deliberately side-effect free beyond the settings files. */
export function shouldInstallWizardDependencies(input: {
    skipDeploy?: boolean;
    installDependencies?: boolean;
}): boolean {
    return input.skipDeploy === true
        ? false
        : toBoolean(input.installDependencies, true);
}

/**
 * Public Docker deployment needs DNS and the Caddy ports before we write a
 * config or start a build. This catches the common two-hour failure up front.
 */
export async function assertPublicDockerPreflight(
    answers: Pick<
        WizardAnswers,
        'deploymentTarget' | 'dockerExposure' | 'publicDomain'
    >,
    options: {
        lookupDomain?: (domain: string) => Promise<{ address: string }>;
        portInUse?: (port: number) => Promise<boolean>;
    } = {}
): Promise<void> {
    if (
        answers.deploymentTarget !== 'docker' ||
        answers.dockerExposure !== 'public'
    ) {
        return;
    }

    const domain = answers.publicDomain?.trim();
    if (!domain) return;
    try {
        await (options.lookupDomain ?? lookup)(domain);
    } catch {
        throw new Error(
            `DNS for ${domain} does not resolve from this machine. Create its A/AAAA record before deploying; no settings were changed.`
        );
    }

    const portInUse = options.portInUse ?? ((port: number) => isPortListening(port, '127.0.0.1'));
    for (const port of [80, 443]) {
        if (await portInUse(port)) {
            throw new Error(
                `Public port ${port} is already in use. Stop the conflicting service before deploying OR3 publicly; no settings were changed.`
            );
        }
    }
}

function parseDeploymentTarget(
    value: unknown
): WizardAnswers['deploymentTarget'] | undefined {
    const target = toStringOrUndefined(value);
    if (!target) return undefined;
    if (
        target === 'local-dev' ||
        target === 'docker' ||
        target === 'configure-only' ||
        target === 'prod-build'
    ) {
        return target;
    }
    throw new Error(`Invalid wizard deployment target "${target}".`);
}

function parseDockerExposure(
    value: unknown
): WizardAnswers['dockerExposure'] | undefined {
    const exposure = toStringOrUndefined(value);
    if (!exposure) return undefined;
    if (exposure === 'private' || exposure === 'public') return exposure;
    throw new Error(`Invalid Docker exposure "${exposure}".`);
}

function parseWizardMode(
    value: unknown
): WizardAnswers['wizardMode'] | undefined {
    const mode = toStringOrUndefined(value);
    if (!mode) return undefined;
    if (
        mode === 'personal-local' ||
        mode === 'preset-local' ||
        mode === 'preset-local-fast' ||
        mode === 'preset-clerk-convex' ||
        mode === 'custom'
    ) {
        return mode;
    }
    throw new Error(`Invalid wizard mode "${mode}".`);
}

function parseCloudSetupEntry(value: unknown): boolean | undefined {
    const raw = toStringOrUndefined(value);
    if (!raw) return undefined;
    const normalized = raw.toLowerCase();
    if (normalized === '1' || normalized === 'true' || normalized === 'yes') {
        return true;
    }
    if (normalized === '0' || normalized === 'false' || normalized === 'no') {
        return false;
    }
    throw new Error(`Invalid cloudSetupEntry "${raw}".`);
}

function normalizeErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}

function shouldApplyConvexEnv(answers: WizardAnswers): boolean {
    return (
        answers.ssrAuthEnabled &&
        answers.authProvider === 'clerk' &&
        usesConvexProvider(answers)
    );
}

function toCompleteWizardAnswers(input: Partial<WizardAnswers>): WizardAnswers {
    const defaults = createDefaultAnswers({
        instanceDir: input.instanceDir ?? process.cwd(),
        envFile: input.envFile,
        presetName: input.presetName,
    });
    return {
        ...defaults,
        ...input,
    };
}

function startLocalDevDetached(
    instanceDir: string,
    packageManager: PackageManager
) {
    // The same command the user is told to run; `.env` decides SSR auth.
    // Host and port match the readiness probe below.
    const command = startCommand(packageManager);
    const child = crossSpawn(command.command, command.args, {
        cwd: instanceDir,
        stdio: 'ignore',
        detached: true,
        env: { ...createCleanWizardDeployEnv(), HOST: '127.0.0.1', PORT: '3000' },
    });
    child.once('error', () => {});
    child.unref();
    return child;
}

async function prepareLocalDevRuntime(
    instanceDir: string,
    packageManager: PackageManager
): Promise<void> {
    const command = runScriptCommand(packageManager, 'postinstall');
    await new Promise<void>((resolvePromise, rejectPromise) => {
        const child = crossSpawn(command.command, command.args, {
            cwd: instanceDir,
            stdio: 'ignore',
            env: createCleanWizardDeployEnv(),
        });

        child.on('error', (error) => {
            rejectPromise(
                new Error(`Failed to prepare local dev runtime: ${normalizeErrorMessage(error)}`)
            );
        });

        child.on('exit', (code) => {
            if (code === 0) {
                resolvePromise();
                return;
            }
            rejectPromise(
                new Error(
                    `Failed to prepare local dev runtime (${packageManager} run postinstall exited with code ${code ?? 'unknown'}).`
                )
            );
        });
    });
}

async function isPortListening(port: number, host = '127.0.0.1'): Promise<boolean> {
    return await new Promise((resolve) => {
        const socket = new Socket();
        let settled = false;

        const done = (value: boolean) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve(value);
        };

        socket.setTimeout(500);
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error', () => done(false));
        socket.connect(port, host);
    });
}

type WizardHostConfig = {
    /** Per-launch token; the host refuses requests without it. */
    token: string;
    /** Stops the host after a finished setup hands off to the app. */
    onShutdown?: () => void;
};

let wizardHost: WizardHostConfig | null = null;

/**
 * Set by the setup wizard's own server (server/wizard/host.ts). The Nuxt app
 * never serves the wizard, so without a host every wizard request is refused.
 */
export function configureWizardHost(config: WizardHostConfig | null): void {
    wizardHost = config;
}

function hasWizardToken(event: H3Event, expectedToken: string): boolean {
    const headerToken = toStringOrUndefined(getHeader(event, 'x-wizard-token'));
    const queryToken = toStringOrUndefined(getQuery(event).token);
    const cookieToken = toStringOrUndefined(getCookie(event, 'or3_wizard_token'));
    return (
        headerToken === expectedToken ||
        queryToken === expectedToken ||
        cookieToken === expectedToken
    );
}

export function assertWebWizardEnabled(event: H3Event): void {
    if (!wizardHost) {
        throw createError({
            statusCode: 404,
            statusMessage: 'Not Found',
        });
    }

    const expectedToken = toStringOrUndefined(wizardHost.token);
    if (!expectedToken) {
        throw createError({
            statusCode: 503,
            statusMessage: 'Wizard token is not configured.',
        });
    }

    if (!hasWizardToken(event, expectedToken)) {
        throw createError({
            statusCode: 403,
            statusMessage: 'Invalid wizard token.',
        });
    }
}

export function getWizardClientToken(event: H3Event): string | undefined {
    const expectedToken = toStringOrUndefined(wizardHost?.token);
    if (!expectedToken) {
        return undefined;
    }
    return hasWizardToken(event, expectedToken) ? expectedToken : undefined;
}

export function setWizardNoStore(event: H3Event): void {
    setHeader(event, 'Cache-Control', 'no-store');
}

export function scheduleWizardShutdown(delayMs = 250): void {
    const shutdown = wizardHost?.onShutdown ?? (() => process.exit(0));
    const timeout = setTimeout(shutdown, Math.max(0, delayMs));
    timeout.unref();
}

export function useWebWizardApi(): Or3CloudWizardApi {
    const g = globalThis as WizardGlobal;
    if (!g[WEB_WIZARD_API_KEY]) {
        g[WEB_WIZARD_API_KEY] = new Or3CloudWizardApi();
    }
    return g[WEB_WIZARD_API_KEY];
}

export async function getOrCreateWizardSession(event: H3Event): Promise<WizardSession> {
    const api = useWebWizardApi();
    const query = getQuery(event);
    const sessionId = toStringOrUndefined(query.sessionId);
    const requestedInstanceDir = toStringOrUndefined(query.instanceDir);

    try {
        if (sessionId) {
            const session = await api.getSession(sessionId);
            if (
                requestedInstanceDir &&
                session.answers.instanceDir !== requestedInstanceDir
            ) {
                return await api.createSession({
                    instanceDir: requestedInstanceDir,
                    includeSecrets: false,
                    prefillFromEnv: true,
                });
            }
            return await api.resumeSession(sessionId);
        }

        const presetName = toStringOrUndefined(query.presetName);
        const instanceDir = requestedInstanceDir;
        const envFile = toStringOrUndefined(query.envFile) as
            | '.env'
            | '.env.local'
            | undefined;
        const packageManager = parsePackageManager(
            toStringOrUndefined(query.packageManager)
        );
        const deploymentTarget = parseDeploymentTarget(query.deploymentTarget);
        const dockerExposure = parseDockerExposure(query.dockerExposure);
        const publicDomain = toStringOrUndefined(query.publicDomain);
        const wizardMode = parseWizardMode(query.wizardMode);
        const cloudSetupEntry = parseCloudSetupEntry(query.cloudSetupEntry);

        return await api.createSession({
            presetName,
            instanceDir,
            envFile,
            packageManager,
            deploymentTarget,
            dockerExposure,
            publicDomain,
            wizardMode,
            cloudSetupEntry,
            includeSecrets: false,
            prefillFromEnv: true,
        });
    } catch (error) {
        throw createError({
            statusCode: 400,
            statusMessage: normalizeErrorMessage(error),
        });
    }
}

export async function patchWizardSession(input: {
    sessionId: string;
    requestId?: string;
    patch: Partial<WizardAnswers>;
}): Promise<WizardSession> {
    const api = useWebWizardApi();
    try {
        return await api.submitAnswers(input.sessionId, input.patch, input.requestId);
    } catch (error) {
        throw createError({
            statusCode: 400,
            statusMessage: normalizeErrorMessage(error),
        });
    }
}

export async function testWizardProviderConnection(input: {
    providerId: string;
    credentials: Record<string, string>;
}) {
    const api = useWebWizardApi();
    return api.testProviderConnection(input.providerId, input.credentials);
}

export async function runWizardDeploy(
    sessionId: string,
    options: DeployOptions
): Promise<WizardDeployResponse> {
    const api = useWebWizardApi();
    const session = await api.getSession(sessionId, { includeSecrets: true });
    const answers = toCompleteWizardAnswers(session.answers);
    const dryRun = toBoolean(options.dryRun, false);
    const packageManager = parseInstallPackageManager(
        options.packageManager ?? answers.packageManager
    );
    // "Apply Only" must only write the selected configuration. In particular,
    // it must never run a package install or patch node_modules behind the
    // user's back.
    const installDependencies = shouldInstallWizardDependencies(options);

    const validation = await api.validate(
        sessionId,
        options.strict === undefined ? {} : { strict: options.strict }
    );

    // Only the server needs the derived credentials. The client consumes
    // validation issues and change summaries, including on failed attempts.
    validation.derived.env = redactWizardEnvironment(validation.derived.env);
    validation.derived.convexEnv = redactWizardEnvironment(validation.derived.convexEnv);
    if (!validation.ok) {
        return {
            ok: false,
            validation,
        };
    }

    if (!dryRun && !options.skipDeploy) {
        await assertPublicDockerPreflight(answers);
    }

    const installPlan = createDependencyInstallPlan(answers);
    const rollbackSnapshots =
        !dryRun && installDependencies && installPlan.packages.length > 0
            ? await captureWizardRollbackSnapshots(answers)
            : [];

    // Persist env/config before dependency installs so a dev rebuild sees the
    // selected provider configuration instead of half-installed packages.
    const applyResult = await api.apply(sessionId, {
        dryRun,
        createBackup: toBoolean(options.createBackup, true),
    });

    applyResult.envUpdates = redactWizardEnvironment(applyResult.envUpdates);

    try {
        await executeDependencyInstallPlan(answers, installPlan, {
            enabled: installDependencies,
            packageManager,
            dryRun,
        });
    } catch (error) {
        if (rollbackSnapshots.length > 0) {
            try {
                await restoreWizardRollbackSnapshots(rollbackSnapshots);
            } catch (rollbackError) {
                throw new Error(
                    `${normalizeErrorMessage(error)}\nRollback failed: ${normalizeErrorMessage(rollbackError)}`
                );
            }
        }
        throw error;
    }

    if (!options.skipDeploy && shouldApplyConvexEnv(answers)) {
        await applyConvexEnv(answers, {
            dryRun: applyResult.dryRun,
        });
    }

    if (options.skipDeploy || applyResult.dryRun) {
        return {
            ok: true,
            validation,
            applyResult,
        };
    }

    if (answers.deploymentTarget === 'local-dev') {
        const localDevUrl = 'http://127.0.0.1:3000';
        let instructions = 'Local dev is running.';
        let accessUrl: string | undefined;
        let started = false;

        await prepareLocalDevRuntime(answers.instanceDir, packageManager);

        const portInUse = await isPortListening(3000, '127.0.0.1');
        if (portInUse) {
            instructions =
                'Port 3000 is already in use. The wizard will not stop unrelated processes; stop the existing service and rerun deployment, or start OR3 manually on a free port.';
        } else {
            const child = startLocalDevDetached(answers.instanceDir, packageManager);
            const stopped = new AbortController();
            const onExit = () => stopped.abort(new Error('Local dev exited before becoming ready.'));
            const onError = () => stopped.abort(new Error('Local dev could not be started.'));
            child.once('exit', onExit);
            child.once('error', onError);
            started = true;
            try {
                await waitForHttpReady(`${localDevUrl}/api/health`, 180_000, stopped.signal);
                accessUrl = localDevUrl;
                instructions =
                    'Local dev started with the updated environment values.';
            } catch (error) {
                if (stopped.signal.aborted) {
                    started = false;
                    instructions =
                        'Local dev exited before it was ready. Run the start command in a terminal to see the error and complete any required secret-store setup.';
                } else {
                    instructions =
                        'Started local dev in background, but startup did not become reachable within timeout. ' +
                        `Check logs and run manually if needed: ${normalizeErrorMessage(error)}`;
                }
            } finally {
                child.off('exit', onExit);
                child.off('error', onError);
            }
        }

        return {
            ok: true,
            validation,
            applyResult,
            deployResult: {
                started,
                commands: [formatStartCommand(packageManager)],
                instructions,
                accessUrl,
                nextSteps: [
                    ...(accessUrl
                        ? ['Open http://127.0.0.1:3000 in your browser.']
                        : [
                            'Ensure port 3000 is free before starting local dev.',
                            `Start the app manually with: ${formatStartCommand(packageManager)}`,
                            'Open http://127.0.0.1:3000 in your browser after startup.',
                        ]),
                    ...(answers.ssrAuthEnabled
                        ? [
                            'Sign in with the admin email and password from setup.',
                            'Open the admin dashboard at /admin to manage your instance.',
                        ]
                        : []),
                ],
            },
        };
    }

    const deployResult = await api.deploy(sessionId);
    return {
        ok: true,
        validation,
        applyResult,
        deployResult,
    };
}
