/** The ready-made folder an owner starts their relay from: `deploy/agent-relay`, already filled in. */
import type { ZippableFile } from 'fflate';
import compose from '../../../deploy/agent-relay/compose.yaml?raw';
import gate from '../../../deploy/agent-relay/gate.conf.template?raw';
import relay from '../../../deploy/agent-relay/relay.toml?raw';

export const RELAY_COMMAND = 'docker compose up -d';

export interface RelayFolder {
    /** The relay's address, as OR3 saved it. */
    url: string;
    contact: string;
    /** This OR3's own address, which the relay asks who may connect. */
    or3: string;
    secret: string;
}
const readMe = (host: string, or3: string) => `Relay for ${or3}

Lets people reach the agents on their own computers from other devices.
It passes sealed traffic along. It can't read it.

You need a Linux server with Docker, with ${host} pointing at it
and ports 80 and 443 open and unused.

1. Copy this folder to that server.
2. In the folder, run:  ${RELAY_COMMAND}
3. In OR3, open Admin, Features and choose Check.

Keep the folder private. It holds the relay's secret (in the hidden file .env).

The relay writes problems, but no addresses, to the server's log. To delete logs
after a week, put this in /etc/systemd/journald.conf.d/or3-relay.conf and run
sudo systemctl restart systemd-journald. It applies to the whole server.

  [Journal]
  MaxRetentionSec=6day
  MaxFileSec=1day

To stop it, run:  docker compose down
`;

export function relayFolder({ url, contact, or3, secret }: RelayFolder): Record<string, string> {
    const { hostname } = new URL(url);
    if (!/^[a-z0-9.-]+$/.test(hostname) || !/^[0-9a-f]{64}$/.test(secret)) throw new Error('Not a relay');
    const settings = relay
        .replace(/^# iroh-relay.*$/m, '# iroh-relay 1.7.0, filled in by OR3.')
        .replace(/^hostname = .*$/m, () => `hostname = ${JSON.stringify(hostname)}`)
        .replace(/^contact = .*$/m, () => `contact = ${JSON.stringify(contact)}`);
    return {
        'READ ME.txt': readMe(hostname, new URL(or3).host),
        'compose.yaml': compose,
        'gate.conf.template': gate,
        'relay.toml': settings,
        '.env': `OR3_URL=${new URL(or3).origin}\nOR3_AGENT_RELAY_TOKEN=${secret}\n`,
    };
}

export async function downloadRelayFolder(folder: RelayFolder) {
    const { strToU8, zipSync } = await import('fflate');
    const files = Object.entries(relayFolder(folder)).map(([name, text]) =>
        // The program that answers the door runs as somebody else and has to read its own file.
        [`or3-relay/${name}`, [strToU8(text), { os: 3, attrs: (name === '.env' ? 0o100600 : 0o100644) << 16 }]] satisfies [string, ZippableFile]);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([zipSync(Object.fromEntries(files)) as Uint8Array<ArrayBuffer>], { type: 'application/zip' }));
    link.download = 'or3-relay.zip';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}
