/**
 * A small floating box for the parts of a stand-in that have no screen here: the pretend computer, and the
 * dialogs its Mac app would draw. Plain DOM on purpose, so nothing about it looks like part of OR3.
 */
import type { HostPrompt } from '../src/contract/index.ts';
import type { PretendConnector } from './pretend-connector.ts';

export interface StandInPanel {
    section(title: string, buttons: Record<string, () => unknown>, status?: () => string): void;
    dialog(prompt: HostPrompt): Promise<boolean>;
    remove(): void;
}
export function standInPanel(title: string): StandInPanel {
    const element = <K extends keyof HTMLElementTagNameMap>(name: K, text = '', style = '') =>
        Object.assign(document.createElement(name), { textContent: text, style });
    const box = element('details', '', 'position:fixed;left:8px;bottom:8px;z-index:2147483000;width:250px;max-height:70vh;overflow:auto;'
        + 'padding:8px;background:#fff7d6;color:#222;border:2px dashed #b58900;font:12px/1.5 system-ui');
    box.open = true;
    box.setAttribute('aria-label', title);
    box.append(element('summary', title, 'cursor:pointer;font-weight:600'));
    const said = element('div', '', 'white-space:pre-wrap');
    const prompts = element('div');
    box.append(prompts, said);
    document.body.append(box);
    const button = (label: string, run: () => unknown) => {
        const made = element('button', label, 'margin:2px;padding:4px 8px;border:1px solid #888;border-radius:4px;background:#fff;color:#222');
        made.type = 'button';
        made.addEventListener('click', async () => {
            try {
                const result = await run();
                said.textContent = typeof result === 'string' ? result : '';
            } catch (error) {
                said.textContent = (error as Error).message;
            }
        });
        return made;
    };
    const updates: (() => void)[] = [];
    const timer = setInterval(() => updates.forEach((update) => update()), 500);
    return {
        section(name, buttons, status) {
            const line = element('div', '', 'white-space:pre-wrap;opacity:.8');
            const part = element('div', '', 'border-top:1px solid #d8c98a;margin-top:6px;padding-top:4px');
            part.append(element('strong', name), line, ...Object.entries(buttons).map(([label, run]) => button(label, run)));
            if (status) updates.push(() => {
                const next = status();
                if (line.textContent !== next) line.textContent = next;
            });
            box.append(part);
        },
        dialog({ title: heading, message, confirm, cancel, expiresAt }) {
            return new Promise((resolve) => {
                const part = element('div', '', 'border:1px solid #888;background:#fff;padding:6px;margin:4px 0');
                part.setAttribute('role', 'alertdialog');
                const finish = (allow: boolean) => () => {
                    clearTimeout(limit);
                    part.remove();
                    resolve(allow);
                };
                const limit = setTimeout(finish(false), expiresAt ? Math.max(0, expiresAt - Date.now()) : 10 * 60_000);
                part.append(element('strong', heading), element('div', message, 'font-size:16px'),
                    button(cancel, finish(false)), button(confirm, finish(true)));
                prompts.append(part);
                box.open = true;
            });
        },
        remove() {
            clearInterval(timer);
            box.remove();
        },
    };
}

/** What someone could do at, or to, the pretend computer. */
export function pretendComputer(panel: StandInPanel, host: PretendConnector) {
    const first = () => {
        const device = host.devices()[0];
        if (!device) throw new Error('Nothing is linked.');
        return device;
    };
    panel.section(host.hostName, {
        'Link your device': () => host.startLink(),
        'Stop linking': () => host.cancelLink(),
        'Go to sleep': () => host.sleep(),
        'Wake up': () => host.wake(),
        'Cut the connection': () => host.network.cut(),
        'End unlocked time': () => host.lockAll(),
        'Block the device': () => host.block(first().deviceId),
        'Allow again': () => host.allowAgain(first().deviceId),
        'Approvals on or off': () => host.change(first().deviceId, { approvals: !first().approvals }),
        'Remove the device': () => host.remove(first().deviceId),
    }, () => {
        const status = host.link;
        return [
            host.asleep ? 'Asleep' : 'Awake',
            status.phase === 'waiting' ? 'Waiting for a device' : status.phase === 'code' ? `${status.deviceName}: ${status.code}` : '',
            ...host.devices().map((item) => `${item.name}: ${item.blocked ? 'blocked' : item.connected ? 'connected' : 'not connected'}` +
                (item.approvals ? ', may approve' : '')),
        ].filter(Boolean).join('\n');
    });
}
