/** Loaded only by `agent-dev-stand-ins.client.ts`, and only in development. */
import { linkErrorText, DESKTOP_BRIDGE_KEY, type LinkErrorCode } from '../../packages/agent-link/src/contract';
import {
    pretendComputer, PretendConnector, pretendDesktop, pretendInstaller, standInPanel, type StandInPanel,
} from '../../packages/agent-link/test-kit';
import { setLinkedSupport, useLinkedConnection, type UnlockResult } from '~/composables/agents/linkedTransport';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { connectorApi } from '~~/shared/agents/connector-api';

const PIN = '493817';

function linkedButtons(panel: StandInPanel) {
    const device = useLinkedConnection()!;
    const said = (result: UnlockResult) => result.ok ? 'Unlocked.' : linkErrorText(result.reason, device.state.hostName || undefined);
    panel.section('This browser', {
        'Turn on Agents': () => useAgentAccess().setUserEnabled(true),
        async 'Link to the first computer'() {
            const [offer] = await device.offers();
            if (!offer) return linkErrorText('offer_unavailable');
            const attempt = device.link(offer, 'This browser');
            void attempt.code.then((code) => { shown = 'Compare: ' + code; }, () => {});
            const outcome = await attempt.outcome;
            shown = '';
            if (!outcome.allowed) return outcome.reason === 'cancelled' ? 'Cancelled.' : linkErrorText(outcome.reason as LinkErrorCode);
            return await useAgentSession().connect() ? 'Linked.' : 'Linked. Turn on Agents to connect.';
        },
        [`Set up PIN ${PIN}`]: async () => said(await device.setUp(PIN)),
        'Set up a passkey': async () => said(await device.setUp()),
        async Unlock() {
            const { lock } = device.state;
            return said(await device.unlock(lock?.state === 'locked' && lock.method === 'pin' ? PIN : undefined));
        },
        'Type a wrong PIN': async () => said(await device.unlock('000000')),
        'Forget the computer': () => device.forget(),
    }, () => {
        const { saved, connection, lock, asleep, end } = device.state;
        return [
            shown, saved ? 'Linked to ' + saved.hostName : 'Not linked',
            [connection, lock?.state, asleep && 'asleep', end && 'ended: ' + end].filter(Boolean).join(', '),
        ].filter(Boolean).join('\n');
    });
}
let shown = '';

function desktopButtons(panel: StandInPanel) {
    const session = useAgentSession();
    let installs = '';
    session.onHostNews(async (what) => {
        if (what !== 'installs') return;
        const result = await session.call<{ installs: { sentence: string; progress?: number }[] }>('GET', connectorApi.installs(), undefined, '');
        if (result.ok) installs = result.value.installs
            .map(item => item.sentence + (item.progress === undefined ? '' : ` ${Math.round(item.progress * 100)}%`)).join('\n');
    });
    panel.section('The Mac app’s window', {
        'Turn on Agents': () => useAgentAccess().setUserEnabled(true),
        'Install OpenClaw': async () => {
            const result = await session.call('POST', connectorApi.installs(), { agentKey: 'openclaw' }, 'Couldn’t start.');
            return result.ok ? '' : result.error;
        },
        'Stop installing': async () => { await session.call('DELETE', connectorApi.install('openclaw'), undefined, ''); },
    }, () => installs);
}

export async function startStandIns(kind: 'linked' | 'desktop') {
    const panel = standInPanel(`Stand-ins: ${kind}. Nothing here is real.`);
    const openclaw = pretendInstaller('openclaw', 'OpenClaw');
    const host = await new PretendConnector({ installers: [openclaw], dialog: prompt => panel.dialog(prompt) }).start();
    pretendComputer(panel, host);
    const bridge = pretendDesktop(host);
    if (kind === 'desktop') {
        Object.assign(window, { [DESKTOP_BRIDGE_KEY]: bridge });
        desktopButtons(panel);
    } else {
        setLinkedSupport({
            access: host.device(),
            offers: async () => host.offers(),
            passkey: (purpose) => panel.dialog({
                id: 'passkey', kind: 'take_over', title: 'Pretend passkey', message: `To ${purpose}.`, confirm: 'Use passkey', cancel: 'Cancel',
            }).then((agreed) => {
                if (!agreed) throw new Error('Closed.');
                return {};
            }),
        });
        linkedButtons(panel);
    }
    // For the console: `or3StandIns.host.network.delay(800)`, `or3StandIns.openclaw.ends = 'failed'`.
    Object.assign(window, { or3StandIns: { host, bridge, openclaw } });
}
