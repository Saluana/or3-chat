/** Sends the content policy with OR3's own pages when the managed web server in front asks for it. */
import { defineNitroPlugin } from 'nitropack/runtime';
import { getRequestHeader } from 'h3';
import { appContentPolicy, SEND_POLICY_HEADER } from '../../shared/security/content-policy';
import { readAgentRelay, relayOrigins } from '../agents/relay';

export default defineNitroPlugin(nitro => {
    nitro.hooks.hook('render:response', async (response, { event }) => {
        const shell = event.context.remoteAccessShell as string | undefined;
        if (!shell && getRequestHeader(event, SEND_POLICY_HEADER) !== '1') return;
        const headers = response.headers ??= {};
        if (!shell && Object.keys(headers).some(name => name.toLowerCase() === 'content-security-policy')) return;
        let relays: string[] = [];
        try {
            const { url, draft } = await readAgentRelay(event);
            // A relay being set up is reachable from the admin pages only, for the check.
            const isAdmin = /^\/admin(?:[/?#]|$)/.test(event.path);
            relays = [...relayOrigins(url), ...(isAdmin ? relayOrigins(draft?.url) : [])];
        } catch { /* The page works without linked devices. */ }
        headers['content-security-policy'] = appContentPolicy([...new Set(relays)], shell);
    });
});
