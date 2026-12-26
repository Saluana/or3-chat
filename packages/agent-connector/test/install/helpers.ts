/** A throwaway home, fake programs and a byte-for-byte picture of a folder. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { InstallError, isInstallPlan, isInstallState } from '../../../agent-link/src/contract/index.ts';
import type { AgentInstaller, InstallPlan, InstallReport } from '../../../agent-link/src/contract/index.ts';

export interface Sandbox {
    root: string;
    home: string;
    /** A folder on the fake person's PATH. */
    bin: string;
    env: Record<string, string>;
    cleanup(): void;
}

export function sandbox(): Sandbox {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'or3-install-')));
    // A space and a quote, as real folders have.
    const home = path.join(root, "Sam's home");
    const bin = path.join(home, 'bin');
    fs.mkdirSync(path.join(home, 'Library', 'Application Support'), { recursive: true });
    fs.mkdirSync(path.join(home, '.local', 'share'), { recursive: true });
    fs.mkdirSync(bin);
    return {
        root,
        home,
        bin,
        env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, USER: 'tester', SHELL: '/bin/sh', TMPDIR: os.tmpdir() },
        cleanup() {
            // Permission tests may leave folders read only.
            const open = (folder: string) => {
                fs.chmodSync(folder, 0o700);
                for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
                    if (entry.isDirectory()) open(path.join(folder, entry.name));
                }
            };
            open(root);
            fs.rmSync(root, { recursive: true, force: true });
        },
    };
}

export function write(file: string, content: string, mode = 0o600) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode });
}

/** A fake program run by the test's own Node. */
export function nodeProgram(file: string, body: string) {
    write(file, `#!${process.execPath}\n${body}`, 0o755);
}

/** Answers the ACP handshake and nothing else. */
export const FAKE_ACP = `
let buffer = '';
process.stdin.on('data', (chunk) => {
    buffer += chunk;
    for (let at; (at = buffer.indexOf('\\n')) >= 0; buffer = buffer.slice(at + 1)) {
        const message = JSON.parse(buffer.slice(0, at));
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, authMethods: [] } }) + '\\n');
    }
});
process.stdin.on('end', () => process.exit(0));
`;

/** Every file, link and folder under `directory`, with its content and permissions. */
export function picture(directory: string): string[] {
    const lines: string[] = [];
    const walk = (folder: string) => {
        for (const name of fs.readdirSync(folder).sort()) {
            const file = path.join(folder, name);
            const stat = fs.lstatSync(file);
            const at = `${path.relative(directory, file)} ${(stat.mode & 0o777).toString(8)}`;
            if (stat.isSymbolicLink()) lines.push(`${at} -> ${fs.readlinkSync(file)}`);
            else if (stat.isDirectory()) (lines.push(`${at}/`), walk(file));
            else lines.push(`${at} ${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`);
        }
    };
    walk(directory);
    return lines;
}

export async function listenInRange(server: net.Server): Promise<number> {
    for (;;) {
        const port = 20_000 + Math.floor(Math.random() * 10_000);
        const listening = await new Promise<boolean>((resolve) => {
            const failed = () => resolve(false);
            server.once('error', failed);
            server.listen(port, '127.0.0.1', () => (server.off('error', failed), resolve(true)));
        });
        if (listening) return port;
    }
}

export async function run(
    installer: AgentInstaller,
    options: { signal?: AbortSignal; onReport?: (report: InstallReport & { canCancel?: boolean }) => void; plan?: InstallPlan } = {},
) {
    const signal = options.signal ?? new AbortController().signal;
    const plan = options.plan ?? (await installer.plan(signal));
    assert.ok(plan, 'expected something to install');
    // The connector refuses anything else.
    assert.ok(isInstallPlan(plan), JSON.stringify(plan));
    const reports: Array<InstallReport & { canCancel?: boolean }> = [];
    await installer.install(
        plan,
        (report) => {
            assert.ok(isInstallState({ canCancel: true, ...report, agentKey: installer.agentKey }), JSON.stringify(report));
            reports.push(report);
            options.onReport?.(report);
        },
        signal,
    );
    return { plan, reports, phase: reports.at(-1)!.phase };
}

/** The sentence a person would see. */
export async function failure(job: Promise<unknown>): Promise<string> {
    try {
        await job;
    } catch (error) {
        assert.ok(error instanceof InstallError, `expected a sentence, got ${String(error)}`);
        return error.message;
    }
    assert.fail('expected the install to fail');
}
