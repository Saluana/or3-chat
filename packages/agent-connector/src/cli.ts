#!/usr/bin/env node
import { LaunchControl, isRunning, requestOpen } from './server/launch-control.ts';
import { ConnectorRuntime } from './runtime/connector-runtime.ts';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JournalStore } from './storage/index.ts';
import { removeUpgradeCopies } from './storage/upgrade-copies.ts';
import { LoopbackConnectorServer, type AdapterRuntime } from './server/index.ts';
import { AgentAdapterError } from './adapters/types.ts';
import { confirmPickedDirectory } from './catalog/working-directory.ts';
import { HostAuthority, LOCAL_OWNER_ID } from './trust/index.ts';
import { allowInTerminal, createRemoteHost } from './remote/index.ts';

const usage =
    'Usage: or3-agent-connector start [--port NUMBER] [--print-url] | open [--print-url] | status | pause [binding-id] | resume | allow | stop-remote | unlink [binding-id] | folder PATH|default [binding-id]';

/** Your own relay's address. `development` uses iroh's free public ones. Without it no other device can be linked. */
const relayUrl = process.env.OR3_AGENT_RELAY_URL || undefined;

export async function runCli(args: string[], runtime?: AdapterRuntime) {
    const [command = 'start', ...options] = args;
    if (command === '--help' || command === 'help' || command === '-h') {
        console.log(usage);
        return;
    }
    if (command === 'desktop' && options.length === 0) {
        const { runDesktop } = await import('./control/desktop.ts');
        return runDesktop(resolve(process.env.OR3_AGENT_DATA_DIR || join(homedir(), '.or3', 'agent-connector')), createRemoteHost({ relayUrl }));
    }
    if (!['start', 'open', 'pause', 'resume', 'status', 'allow', 'stop-remote', 'unlink', 'folder'].includes(command)) {
        console.error(usage);
        process.exitCode = 1;
        return;
    }
    const print = options.includes('--print-url');
    const [argument, value, ...extra] = options.filter((v) => v !== '--print-url');
    const dataDir = resolve(process.env.OR3_AGENT_DATA_DIR || join(homedir(), '.or3', 'agent-connector'));
    const previous = process.cwd();
    const store = new JournalStore({ dataDir });
    try {
        if (command === 'start' || command === 'open') {
            process.chdir(dataDir);
            if (command === 'open') {
                try {
                    return await requestOpen(print);
                } catch (error) {
                    const code = (error as NodeJS.ErrnoException).code;
                    if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw error;
                    console.error(
                        "No OR3 connector is running on this computer. Run 'or3-agent-connector start' to launch it.",
                    );
                    process.exitCode = 1;
                    return;
                }
            }
            const port = argument === '--port' ? Number(value) : 0;
            if (
                extra.length ||
                (argument && argument !== '--port') ||
                !Number.isInteger(port) ||
                port < 0 ||
                port > 65535
            )
                throw Error('invalid_port');
            try {
                store.claimForeground();
            } catch (error) {
                if (error instanceof Error && error.message === 'already_running') return await requestOpen(print);
                throw error;
            }
            // Reuse the browser's loopback origin across ordinary restarts.
            let listenPort = port;
            if (!argument) {
                try {
                    const saved = Number(readFileSync('listen-port', 'utf8'));
                    if (Number.isInteger(saved) && saved > 0 && saved <= 65535) listenPort = saved;
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                }
            }
            const control = new LaunchControl(dataDir);
            const remote = createRemoteHost({
                relayUrl,
                onTerminalQuestion: () => console.log("OR3 needs your OK. Run 'or3-agent-connector allow' in another terminal window."),
            });
            const server = new LoopbackConnectorServer({
                store,
                link: remote.link,
                runtime: runtime ?? new ConnectorRuntime({ store }),
                port: listenPort,
                onExchange: (nonce) => control.remove(nonce),
            });
            try {
                const launch = await server.start({ recoverBindings: true, fallbackPort: !argument });
                if (listenPort && launch.port !== listenPort)
                    console.warn(`Port ${listenPort} is busy. Using ${launch.port}. Open the new launch link to reconnect this browser.`);
                removeUpgradeCopies(dataDir, 7 * 24 * 60 * 60_000);
                const temporary = 'listen-port.' + process.pid;
                writeFileSync(temporary, String(launch.port), { flag: 'wx', mode: 0o600 });
                renameSync(temporary, 'listen-port');
                await control.listen(() => server.issueLaunch());
                await remote.start();
                const url = control.open(launch, print);
                if (url) console.log(url);
                console.log(
                    'OR3 Agent Chat is running locally. Closing the browser leaves it running. Press Ctrl+C to stop the connector.',
                );
                await new Promise<void>((resolve) => {
                    const stop = () => {
                        for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.off(signal, stop);
                        resolve();
                    };
                    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, stop);
                });
            } finally {
                try {
                    await control.close();
                } finally {
                    try {
                        await remote.stop();
                    } finally {
                        await server.close();
                    }
                }
            }
        } else if (command === 'allow') {
            if (!await allowInTerminal(store)) process.exitCode = 1;
        } else {
            if (command === 'pause' && argument) store.setBindingStatus(LOCAL_OWNER_ID, argument, 'paused');
            else if (command === 'pause' || command === 'resume') store.setPaused(command === 'pause');
            if (command === 'stop-remote') new HostAuthority(store).stopAllRemoteAccess();
            if (command === 'unlink' || command === 'folder') {
                const folder = command === 'folder';
                const bindings = store.listBindings(LOCAL_OWNER_ID)
                    .filter((b) => b.status !== 'disconnected' && (!folder || b.protocol === 'acp'));
                const id = (folder ? value : argument) ?? (bindings.length === 1 ? bindings[0]?.id : undefined);
                if (folder) {
                    if (!argument || extra.length) {
                        console.error(usage);
                        process.exitCode = 1;
                        return;
                    }
                    if (id) {
                        // A person typed this on the host, so a relative path means the shell's folder.
                        const picked = argument === 'default' ? undefined : confirmPickedDirectory(resolve(argument));
                        store.setLastFolder(LOCAL_OWNER_ID, id, picked?.isDefaultSafeDir ? undefined : picked);
                        console.log('New chats with this agent will work in ' +
                            (picked?.path ?? store.getBinding(LOCAL_OWNER_ID, id).workingDirectory.path) + '.');
                        return;
                    }
                }
                if (!id) {
                    console.error('Specify a binding ID from status.');
                    process.exitCode = 1;
                    return;
                }
                store.setBindingStatus(LOCAL_OWNER_ID, id, 'disconnected');
                console.log('Unlinked. Private history and external agent files are preserved.');
            }
            if (command === 'status') {
                process.chdir(dataDir);
                console.log(await isRunning() ? 'Running.' : 'Not running.');
            }
            const host = store.getHostState();
            console.log(
                'Host ' +
                    (host.paused ? 'paused' : 'enabled') +
                    '. Remote switch ' +
                    (host.hostRemoteEnabled ? 'on' : 'off') +
                    '.',
            );
            if (command === 'stop-remote') return;
            for (const b of store.listBindings(LOCAL_OWNER_ID)) console.log(b.id + ' ' + b.status);
        }
    } finally {
        if (process.cwd() !== previous) process.chdir(previous);
        store.close();
    }
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    runCli(process.argv.slice(2)).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
            console.error("That port is busy. Run 'or3-agent-connector start' without --port to choose a free port.");
            process.exitCode = 1;
            return;
        }
        console.error(
            error instanceof AgentAdapterError
                ? error.message
                : error instanceof Error && error.message === 'already_running'
                ? 'A connector is already running.'
                : 'Unable to complete this local command. Check the connector data directory and command options.',
        );
        process.exitCode = 1;
    });
}
