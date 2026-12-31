import { providerEndpoint, validLocalBucket } from '../local-provider-config';
import type { WizardAnswers } from './types';

// Keep step checks browser-safe and in sync with final server validation.
export function validateSupabaseProviders(answers: WizardAnswers, errors: string[]) {
    const auth = answers.authProvider === 'supabase';
    const database = answers.syncProvider === 'postgresql';
    const storage = answers.storageEnabled && answers.storageProvider === 'supabase';
    if (answers.ssrAuthEnabled && answers.limitsEnabled && answers.limitsStorageProvider === 'postgresql' && !database) {
        errors.push('OR3_LIMITS_STORAGE_PROVIDER=postgresql requires the PostgreSQL workspace database.');
    }
    if (!answers.ssrAuthEnabled || !(auth || database || storage)) return;

    if (answers.deploymentTarget === 'docker') {
        errors.push('The local Supabase package requires a source installation. Choose a different Docker profile.');
    }
    if (database) {
        if (!providerEndpoint(answers.postgresDatabaseUrl, 'database', answers.postgresConnection?.trim() || 'local')) {
            errors.push('OR3_POSTGRES_DATABASE_URL must match the PostgreSQL connection mode.');
        }
    }
    if (auth || storage) {
        if (!providerEndpoint(answers.supabaseUrl, 'api', answers.supabaseConnection?.trim() || 'local')) {
            errors.push(`Supabase ${auth ? 'Auth' : 'Storage'} requires OR3_SUPABASE_URL matching the API connection mode.`);
        }
    }
    if (auth && answers.supabaseOAuthProviders?.trim() &&
        answers.supabaseOAuthProviders.split(',').some(id => !['github', 'google'].includes(id.trim()))) {
        errors.push('OR3_SUPABASE_OAUTH_PROVIDERS accepts google and github.');
    }
    if (storage && !answers.syncEnabled) {
        errors.push('Supabase Storage needs data sync to verify attachments. Enable data sync or turn off file storage.');
    }
    if (storage && !['standard', 'direct'].includes(answers.supabaseStorageTransfers?.trim() || 'standard')) {
        errors.push('OR3_SUPABASE_STORAGE_TRANSFERS must be standard or direct.');
    }
    if (auth && !answers.supabaseAnonKey?.trim()) {
        errors.push('OR3_SUPABASE_ANON_KEY is required for Supabase Auth.');
    }
    if (storage) {
        if (!answers.supabaseServiceRoleKey?.trim()) {
            errors.push('OR3_SUPABASE_SERVICE_ROLE_KEY is required for Supabase Storage.');
        }
        if (!validLocalBucket(answers.supabaseBucket)) {
            errors.push('OR3_SUPABASE_BUCKET must name a private bucket.');
        }
    }
}
