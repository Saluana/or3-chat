/** Legacy inventories describe mutable objects and cannot replay independent deletion decisions. */
export function assertLegacyBackupStorage(env: Record<string, string>) {
  if ((env.OR3_ACCOUNT_DELETION_ENABLED !== undefined && env.OR3_ACCOUNT_DELETION_ENABLED !== 'false') ||
      env.OR3_ACCOUNT_DELETION_VAULT_CATALOG_PATH) {
    throw new Error('Managed backup and restore do not support account deletion. Verify an isolated SQLite checkpoint against the original independent deletion journal.');
  }
  if (env.OR3_STORAGE_S3_GENERATION_NAMESPACE_ID || env.OR3_STORAGE_S3_GENERATION_JOURNAL_PATH ||
      (env.OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED !== undefined && env.OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED !== 'false')) {
    throw new Error('Managed backup and restore do not support S3 generations. Verify an isolated SQLite checkpoint against the original independent deletion journal.');
  }
}
