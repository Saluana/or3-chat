import { constants, promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { EXTENSIONS_BASE_DIR } from '../admin/extensions/paths';
import { acquisitionConfig } from '../utils/plugins/acquisition/config';
import { shopPath } from './files';

/** Check the actual installation mount, which can differ from the download temp directory. */
export async function storageReady(path: string, requiredBytes: number): Promise<boolean> {
    try {
        const info = await fs.stat(path);
        if (!info.isDirectory()) return false;
        await fs.access(path, constants.W_OK | constants.X_OK);
        const disk = await fs.statfs(path);
        return disk.bavail * disk.bsize >= requiredBytes;
    } catch (error) {
        const parent = dirname(path);
        return (error as NodeJS.ErrnoException).code === 'ENOENT' && path !== parent
            ? storageReady(parent, requiredBytes) : false;
    }
}

export async function shopInstallIssue(bytes: number) {
    const config = acquisitionConfig();
    if (!config.installEnabled) return 'Marketplace installation is disabled. Enable it in site configuration before adding plugins.';
    if (!await storageReady(EXTENSIONS_BASE_DIR, config.reserveBytes + bytes * 3))
        return 'Plugin storage needs attention. Check write access and free space on the extensions volume.';
    if (!await storageReady(shopPath('offers'), 65536))
        return 'Shop storage needs attention. Check write access and free space in the admin data folder.';
    return null;
}
