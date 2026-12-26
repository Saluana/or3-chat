/**
 * Who answers at this address, for OR3's Mac app before anyone has signed in.
 *
 * An intentional public read with no `can()` check. It returns nothing about people, workspaces,
 * plugins or how the server is set up beyond what its own sign-in page already shows. Keep it that way.
 * The app treats every word here as untrusted: it can't name an update, a download or a command.
 */
import { defineEventHandler, setResponseHeader } from 'h3';
import { useRuntimeConfig } from '#imports';
import { getAuthProvider } from '../auth/registry';
import { readAgentRelay } from '../agents/relay';
import { isSsrAuthEnabled } from '../utils/auth/is-ssr-auth-enabled';
import { readAgentsSwitch } from './agents/_request';
import { PROTOCOL_VERSION } from '../../packages/agent-link/src/contract/version';

export interface ServerInfo {
    or3: true;
    name: string;
    version: string;
    /** People have accounts here. */
    accounts: boolean;
    /** Signing in through the normal browser works. Otherwise the app shows the server's own page. */
    appSignIn: boolean;
    /** Agent link versions this server's pages speak. */
    agentLink: number[];
    /** Agents is turned on here. */
    agents: boolean;
    relayUrl?: string;
}
export default defineEventHandler(async (event): Promise<ServerInfo> => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const config = useRuntimeConfig(event);
    const accounts = isSsrAuthEnabled(event);
    const { enabled } = accounts ? await readAgentsSwitch() : { enabled: false };
    const relayUrl = enabled ? (await readAgentRelay(event)).url : undefined;
    return {
        or3: true,
        name: String(config.public.branding.appName || 'OR3').slice(0, 80),
        version: String(config.or3Version || ''),
        accounts,
        appSignIn: accounts && !!getAuthProvider(String(config.auth.provider))?.startAppSession,
        agentLink: [PROTOCOL_VERSION],
        agents: enabled,
        ...(relayUrl && { relayUrl }),
    };
});
