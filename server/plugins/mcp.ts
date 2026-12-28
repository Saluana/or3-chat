import { defineNitroPlugin } from 'nitropack/runtime';
import { getShutdownRuntime } from '../utils/shutdown/runtime';

export default defineNitroPlugin(app => {
    if (process.env.OR3_MCP_ENABLED !== 'true') return;
    const { controller } = getShutdownRuntime();
    if (controller.validationOnly()) return;
    let busy = false;
    const timer = setInterval(() => {
        if (busy || !controller.canStartWork()) return;
        busy = true;
        // The sign-in library behind it is large, so servers without cloud agents never load it.
        void controller.track(import('../mcp/routine').then(({ dispatch }) => dispatch())).catch(() => {}).finally(() => { busy = false; });
    }, 1000);
    timer.unref();
    app.hooks.hook('close', () => { clearInterval(timer); });
});
