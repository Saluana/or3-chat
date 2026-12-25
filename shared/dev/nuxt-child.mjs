import { runCommand } from '@nuxt/cli';

// The public CLI command returns an async close handle. Its ordinary signal
// path can exit before Nitro worker cleanup, so this owned child awaits that
// handle. The outer OR3 supervisor owns replacement and the process group.
// Disable Nuxt's warming forks: one lifecycle owner must close the live app.
const inheritedSignals = new Map(['SIGTERM', 'SIGINT'].map(signal => [signal, new Set(process.listeners(signal))]));
function claimSignalOwnership() {
    // Listhen's auto-close registers immediate process.exit signal handlers.
    // They would race this awaited close even with Nuxt's forks disabled.
    // Retain inherited handlers; this owned CLI delegates newly registered
    // runtime cleanup to Nuxt's close hooks instead of a second exit path.
    for (const [signal, inherited] of inheritedSignals) {
        for (const listener of process.listeners(signal)) {
            if (listener !== close && !inherited.has(listener)) process.removeListener(signal, listener);
        }
    }
}
const startup = runCommand('dev', [...process.argv.slice(2), '--no-fork'], {
    overrides: { hooks: { listen: claimSignalOwnership } },
});
let closing;
let ownerWatch;
function close() {
    if (closing) return closing;
    clearInterval(ownerWatch);
    closing = (async () => {
        const timeout = setTimeout(() => {
            console.error('[shutdown] Development cleanup exceeded 20 seconds');
            process.exit(1);
        }, 20_000);
        timeout.unref();
        let code = 0;
        try {
            const { result } = await startup;
            if (!result || typeof result.close !== 'function') throw new Error('Nuxt did not provide its lifecycle close handle');
            await result.close();
        } catch (error) {
            console.error('[shutdown] Development cleanup failed:', error instanceof Error ? error.message : 'close_failed');
            code = 1;
        } finally { clearTimeout(timeout); }
        // This is the sole final-exit owner of the development CLI process.
        // Managed application exit remains owned by Nitro.
        process.exit(code);
    })();
    return closing;
}
process.once('SIGTERM', close);
process.once('SIGINT', close);
// This child runs in its own process group, so nothing else stops it when the
// supervisor is killed outright. The supervisor names itself because it can exit
// before this module runs; reparenting covers a launch without that name.
const parentPid = process.ppid;
const ownerPid = Number(process.env.OR3_DEV_SUPERVISOR_PID) || parentPid;
function ownerAlive() {
    if (process.ppid !== parentPid) return false;
    try { process.kill(ownerPid, 0); return true; }
    catch (error) { return error.code === 'EPERM'; }
}
if (ownerPid > 1) {
    ownerWatch = setInterval(() => {
        if (ownerAlive()) return;
        console.error('[shutdown] Development supervisor exited; closing its server');
        void close();
    }, 2_000);
    ownerWatch.unref();
}
try { await startup; claimSignalOwnership(); }
catch (error) {
    console.error(error instanceof Error ? error.message : 'Development startup failed');
    await close();
}
