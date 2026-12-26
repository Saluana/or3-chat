import fs from 'node:fs';
import path from 'node:path';

const fixture = path.join(import.meta.dirname, 'mock-acp-agent.mjs');

/**
 * Stand-ins under the reviewed program names, found through PATH like the real
 * ones. The connector drops unknown variables, so the script sets the mock's own.
 */
export function installMock(bin: string, env: Record<string, string>) {
    const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
    const exports = Object.entries(env)
        .filter(([name]) => name.startsWith('MOCK_'))
        .map(([name, value]) => `export ${name}=${quote(value)}\n`)
        .join('');
    for (const name of ['hermes', 'codex-acp']) {
        fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${exports}exec "${process.execPath}" "${fixture}" "$@"\n`, {
            mode: 0o755,
        });
    }
}
