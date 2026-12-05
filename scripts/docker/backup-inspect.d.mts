export const INSPECTION_PROFILE: Readonly<{ contract: 1; sqlite: string; filesystem: string }>;
export const S3_INSPECTION_PROFILE: Readonly<{ contract: 2; sqlite: string; s3: string }>;
export const HISTORY_SQLITE_VERSION: string;
export const HISTORY_MIGRATIONS: readonly string[];
export const QUALIFIED_MIGRATIONS: readonly string[];
export type BackupInventory = { entries: Map<string, { type: string; size: number; original: string }>; selected: string[]; bytes: number };
export function assertInspectionProfile(profile: unknown): void;
export function assertS3InspectionProfile(profile: unknown): void;
export function assertArchiveInspectionProfile(profile: unknown): void;
export function readBackupInventory(text: string): BackupInventory;
export function inspectCanonicalReferences(Database: Function, databasePath: string, inventory: BackupInventory, storageRoot: string): { contract: number; inspectedMetadata: number; liveAttachments: number; complete: boolean };
export function iterateS3References(Database: Function, databasePath: string, options: { keyPrefix: string }): Generator<{ workspaceId: string; hash: string; storageId: string; sizeBytes: number; templateMediaId?: string; templateMime?: string }>;
export function summarizeS3References(Database: Function, databasePath: string, options: { keyPrefix: string }): { contract: 2; references: number; payloadBytes: number };

export type SyncSemanticAudit = { historyIncarnation?: string; contract: 1; complete: boolean; healthy: boolean; degraded: boolean; inspectedRecords: number; faultCount: number; faults: Array<{ table: string; rowid?: string; keySha256?: string; itemOrdinal?: string; serverVersion?: string; reason: string }>; diagnosticsTruncated: boolean };
export function inspectSyncSemantics(Database: Function, databasePath: string, options?: { requireHistoryIncarnation?: boolean }): SyncSemanticAudit;
