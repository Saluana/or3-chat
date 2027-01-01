/**
 * @module shared/cloud/wizard/apply
 *
 * Purpose:
 * Writes validated wizard configuration to disk. Handles env file
 * merging, provider module file generation, and theme installation.
 *
 * Responsibilities:
 * - Non-destructive env file writing via `writeEnvFileDetailed()`
 * - Provider module file generation (`or3.providers.generated.json`)
 * - Theme installation pipeline (no-op in v1 via `NoopThemeInstaller`)
 * - Dry-run mode for previewing changes without writing
 * - Backup creation before overwriting env files
 *
 * Non-responsibilities:
 * - Validation (must pass before apply; throws on failure)
 * - Deploy/boot commands (see deploy.ts)
 * - Session management (see api.ts)
 *
 * Constraints:
 * - `applyAnswers()` validates before writing and throws if validation fails.
 * - Only wizard-owned env keys are updated; existing unrelated keys,
 *   comments, and formatting are preserved.
 * - The provider modules file is always fully overwritten (not merged).
 *
 * @see writeEnvFileDetailed for the underlying env file writer
 * @see renderProviderModulesFile for the generated file format
 */
import { readFile, writeFile, rename, rm, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { parse } from 'dotenv';
import { providerEndpoint } from '../local-provider-config';
import { providerMetadataSchema, PROVIDER_METADATA_FILENAME } from '../provider-metadata';
import { resolve } from 'node:path';
import { writeEnvFileDetailed } from '../../../server/admin/config/env-file';
import {
    deriveLocalDevConvexEnvLocalUpdates,
    deriveWizardOwnedEnvUpdates,
} from './derive';
import { validateAnswers } from './validation';
import { initialLoginCredentials, writeInitialCredentialsFile } from './initial-credentials';
import type { WizardAnswers, WizardApplyResult } from './types';

/**
 * Describes what themes would be installed and whether installation is supported.
 * In v1, `supported` is always `false` (no-op installer).
 */
export interface ThemeInstallPlan {
    mode: WizardAnswers['themeInstallMode'];
    themes: string[];
    /** When false, theme installation is a no-op. */
    supported: boolean;
    /** Advisory messages about installation limitations. */
    notes: string[];
}

/**
 * Interface for theme installation strategies.
 * Allows future implementations to install theme packages on demand.
 */
export interface ThemeInstaller {
    /** Compute an install plan without side effects. */
    plan(answers: WizardAnswers): ThemeInstallPlan;
    /** Execute the install plan (no-op when `plan.supported` is false). */
    execute(plan: ThemeInstallPlan): Promise<void>;
}

/**
 * No-op theme installer for v1.
 * Always returns `supported: false` and does nothing on `execute()`.
 * The `OR3_DEFAULT_THEME` env var is still written by the apply layer.
 */

export class NoopThemeInstaller implements ThemeInstaller {
    plan(answers: WizardAnswers): ThemeInstallPlan {
        const notes: string[] = [];
        if (answers.themeInstallMode !== 'use-existing') {
            notes.push(
                'Theme installation pipeline is not enabled in v1; only OR3_DEFAULT_THEME is written.'
            );
        }
        return {
            mode: answers.themeInstallMode,
            themes: answers.themesToInstall,
            supported: false,
            notes,
        };
    }

    async execute(_plan: ThemeInstallPlan): Promise<void> {
        return;
    }
}

/** Data only: the generated provider list is never executed by configuration. */
export function renderProviderModulesFile(modules: string[]): string {
    const data = providerMetadataSchema.parse({ schemaVersion: 1, modules });
    return JSON.stringify({ ...data, modules: [...new Set(data.modules)] }, null, 4) + '\n';
}

/** Resolves the absolute path to `or3.providers.generated.json` in the instance directory. */
export function getProviderModuleFilePath(instanceDir: string): string {
    return resolve(instanceDir, PROVIDER_METADATA_FILENAME);
}

/**
 * Validates answers, then writes env file and provider module file to disk.
 *
 * Behavior:
 * 1. Runs `validateAnswers()` and throws if validation fails.
 * 2. Derives wizard-owned env updates from the validated answers.
 * 3. Optionally executes theme installation plan.
 * 4. Writes env file via `writeEnvFileDetailed()` with optional backup.
 * 5. Writes `or3.providers.generated.json` with selected provider modules.
 *
 * Constraints:
 * - In dry-run mode (`options.dryRun` or `answers.dryRun`), no files are
 *   written but the result describes what would have been written.
 * - Backup creation defaults to `!answers.skipWriteBackup`.
 *
 * @throws Error when validation fails (joined error messages).
 */
export async function applyAnswers(
    answers: WizardAnswers,
    options: {
        dryRun?: boolean;
        createBackup?: boolean;
        themeInstaller?: ThemeInstaller;
    } = {}
): Promise<WizardApplyResult> {
    const validation = validateAnswers(answers);
    if (!validation.ok) {
        throw new Error(validation.errors.join('\n'));
    }

    const dryRun = options.dryRun ?? answers.dryRun;
    const envUpdates = deriveWizardOwnedEnvUpdates(validation.derived.env);
    // Compare against the same settings revision the writer will replace.
    // Erasure can still be running after intake stops or Storage changes.
    const expectedContent = await readFile(resolve(answers.instanceDir, answers.envFile), 'utf8').catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
        throw error;
    });
    const current = parse(expectedContent);
    // Setup has no invitation-key rotation control. Respect even a key
    // installed after the session opened, including during a dry run.
    if (current.OR3_AUTH_INVITE_TOKEN_SECRET?.trim()) delete envUpdates.OR3_AUTH_INVITE_TOKEN_SECRET;
    const previous = providerEndpoint(current.OR3_SUPABASE_URL, 'api', current.OR3_SUPABASE_CONNECTION?.trim() || 'local');
    const next = providerEndpoint(answers.supabaseUrl, 'api', answers.supabaseConnection?.trim() || 'local');
    const sameProject = previous && previous.origin === next?.origin;
    const serviceKey = envUpdates.OR3_SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (current.OR3_ACCOUNT_DELETION_DEDICATED_SUPABASE === 'true') {
        if (!answers.ssrAuthEnabled || answers.authProvider !== 'supabase' || !sameProject) {
            throw new Error('Finish pending account deletions and update the dedicated Supabase configuration before changing projects or sign-in providers.');
        }
        if (!serviceKey) delete envUpdates.OR3_SUPABASE_SERVICE_ROLE_KEY;
    }
    if (serviceKey && !sameProject && serviceKey === current.OR3_SUPABASE_SERVICE_ROLE_KEY?.trim()) {
        throw new Error('Enter the service role key for the new project before changing Supabase Storage.');
    }
    const localDevConvexEnvLocalUpdates = deriveLocalDevConvexEnvLocalUpdates(answers);
    const providerModuleFilePath = getProviderModuleFilePath(answers.instanceDir);
    const backupFiles: string[] = [];
    const writtenFiles: string[] = [];
    let credentialsPath: string | undefined;

    const themeInstaller = options.themeInstaller ?? new NoopThemeInstaller();
    const themePlan = themeInstaller.plan(answers);
    if (!dryRun && themePlan.supported) {
        await themeInstaller.execute(themePlan);
    }

    if (!dryRun) {
        await mkdir(answers.instanceDir, { recursive: true });
        const envWrite = await writeEnvFileDetailed(envUpdates, {
            expectedContent,
            instanceDir: answers.instanceDir,
            envFile: answers.envFile,
            createBackup: options.createBackup ?? !answers.skipWriteBackup,
        });
        if (envWrite.changed) writtenFiles.push(envWrite.path);
        if (envWrite.backupPath) backupFiles.push(envWrite.backupPath);

        if (
            answers.envFile !== '.env.local' &&
            Object.keys(localDevConvexEnvLocalUpdates).length > 0
        ) {
            const envLocalWrite = await writeEnvFileDetailed(localDevConvexEnvLocalUpdates, {
                instanceDir: answers.instanceDir,
                envFile: '.env.local',
                createBackup: options.createBackup ?? !answers.skipWriteBackup,
            });
            if (envLocalWrite.changed) writtenFiles.push(envLocalWrite.path);
            if (envLocalWrite.backupPath) backupFiles.push(envLocalWrite.backupPath);
        }

        const contents = renderProviderModulesFile(validation.derived.providerModules);
        const temporary = providerModuleFilePath + '.' + randomUUID() + '.tmp';
        try {
            await writeFile(temporary, contents, 'utf8');
            await rename(temporary, providerModuleFilePath);
        } finally {
            await rm(temporary, { force: true });
        }
        writtenFiles.push(providerModuleFilePath);
        credentialsPath = await writeInitialCredentialsFile(answers.instanceDir, initialLoginCredentials(answers)) ?? undefined;
        if (credentialsPath) writtenFiles.push(credentialsPath);
    }

    return {
        writtenFiles,
        credentialsPath,
        backupFiles,
        envUpdates,
        providerModules: validation.derived.providerModules,
        dryRun,
    };
}
