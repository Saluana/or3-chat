import type { DesktopBridge } from '../../../packages/agent-link/src/contract';
import { AgentRequestError, deliverApiEvent, readAnswer, type AgentTransport } from './agentTransport';

/** The Mac app's window. The shell holds the connection, so there is no address, session or key here. */
export function createDesktopTransport(bridge: DesktopBridge): AgentTransport {
    return {
        async exchange() {
            throw new AgentRequestError(401);
        },
        async request<T>(...[method, path, body, signal]: Parameters<AgentTransport['request']>) {
            const answer = await bridge.request({ method, path, ...(body === undefined ? {} : { body }) }, signal)
                .catch(() => { throw new AgentRequestError(null); });
            return readAnswer<T>(answer);
        },
        subscribe(handlers, lastEventId) {
            return bridge.events(lastEventId, item => deliverApiEvent(item, handlers), () => handlers.lost());
        },
    };
}
