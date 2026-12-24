/**
 * Development only: `?or3-agents=linked` or `?or3-agents=desktop` puts pretend agents behind the real
 * screens, for this tab until `?or3-agents=off`. See `packages/agent-link/README.md`. Production builds
 * drop everything inside the `if`, and with it the stand-ins. Its name puts it before `agent-navigation`,
 * which picks the way to reach agents.
 */
export default defineNuxtPlugin(async () => {
    if (import.meta.dev) {
        const KEY = 'or3:agent-stand-ins';
        const kind = new URLSearchParams(location.search).get('or3-agents') ?? sessionStorage.getItem(KEY);
        if (kind === 'linked' || kind === 'desktop') {
            sessionStorage.setItem(KEY, kind);
            const { startStandIns } = await import('~/utils/agents-stand-ins');
            await startStandIns(kind);
        } else sessionStorage.removeItem(KEY);
    }
});
