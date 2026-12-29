// The hardened Node executable can only load native modules signed by our team.
// Extract just these two bindings from the same pinned packages that npm ci installs.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { packages } = JSON.parse(readFileSync(new URL('./openclaw-runtime-lock.json', import.meta.url), 'utf8'));
const dest = join(process.argv[2], 'openclaw-native');
mkdirSync(dest, { recursive: true });
for (const name of ['fs-safe', 'proc-safe']) {
    const { resolved, integrity } = packages['node_modules/@openclaw/' + name + '-darwin-arm64'];
    if (new URL(resolved).origin !== 'https://registry.npmjs.org') throw Error('Unexpected registry');
    const data = execFileSync('curl', ['-fsS', '--retry', '3', '--proto', '=https', resolved], { maxBuffer: 8 << 20 });
    if ('sha512-' + createHash('sha512').update(data).digest('base64') !== integrity) throw Error('Bad ' + name + ' checksum');
    const file = name + '-native.node';
    const binding = execFileSync('/usr/bin/tar', ['-xzOf', '-', 'package/' + file], { input: data, maxBuffer: 8 << 20 });
    writeFileSync(join(dest, file), binding);
}
