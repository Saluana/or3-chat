import { verifyProBackup } from '../../server/admin/pro/verify-backup';
import { resolveAcquisitionConfig } from '../../server/utils/plugins/acquisition/config';

const [directory, receiptKeyFile, siteId, acquisitionId, releaseId, installedRoot, ...extra] =
    process.argv.slice(2);
if (
    !directory ||
    !receiptKeyFile ||
    !siteId ||
    !acquisitionId ||
    !releaseId ||
    installedRoot === '' ||
    extra.length
) {
    console.error(
        'Usage: verify-pro-backup.ts DIRECTORY RECEIPT_KEYS SITE_ID ACQUISITION_ID RELEASE_ID [INSTALLED_EXTENSIONS_ROOT]'
    );
    process.exitCode = 2;
} else {
    try {
        const result = await verifyProBackup({
            directory,
            receiptKeyFile,
            siteId,
            acquisitionId,
            releaseId,
            installedRoot,
            config: resolveAcquisitionConfig(),
        });
        console.log(
            JSON.stringify({
                ...result,
                installedChecked: installedRoot !== undefined,
            })
        );
    } catch {
        console.error(
            'Pro backup verification failed. Check the expected IDs, trusted keys, archive and restored installation.'
        );
        process.exitCode = 1;
    }
}
