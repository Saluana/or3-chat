import { pruneFileShares } from '../utils/storage/file-shares';

export default defineNitroPlugin((nitro) => {
    const clean = () => {
        try { pruneFileShares(); }
        catch { console.warn('[files] Could not remove expired shares. Will retry.'); }
    };
    clean();
    const timer = setInterval(clean, 15 * 60_000);
    timer.unref();
    nitro.hooks.hook('close', () => clearInterval(timer));
});
