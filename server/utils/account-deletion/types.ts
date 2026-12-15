import type { SqliteRawDatabase } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js';
import type { AccountJournal } from './journal';
import type { ClosurePrincipal, ClosureScope } from './sqlite';

export type Database = SqliteRawDatabase;
export interface JobDetails {
    subject: ClosurePrincipal & { identityBinding: string };
    scope: ClosureScope;
    billingEnabled: boolean;
    billingBinding: string;
    vaultBinding: string;
}
export interface DeletionContext {
    getDb(): Database;
    journal: AccountJournal;
    accepting: boolean;
    providerId: string;
    keyPrefix: string;
    billingEnabled: boolean;
    vaultBinding: string;
}
