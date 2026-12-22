import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { packedSdkManifest } from './publish-entries.mjs';

const packageRoot = resolve(import.meta.dirname, '..');

// Build a disposable publish tree. Even an interrupted pack must never leave
// the working checkout pointing at compiled files.
const [flag, output] = process.argv.slice(2);
if (flag !== '--destination' || !output) throw new Error('Expected --destination <directory>');
const stage = mkdtempSync(resolve(tmpdir(), 'or3-sdk-pack-'));
try {
    const packed = packedSdkManifest(readFileSync(resolve(packageRoot, 'package.json'), 'utf8'));
    for (const file of JSON.parse(packed).files) {
        const source = resolve(packageRoot, file);
        if (existsSync(source)) cpSync(source, resolve(stage, file), { recursive: true });
    }
    writeFileSync(resolve(stage, 'package.json'), packed);
    execFileSync('bun', ['pm', 'pack', '--destination', resolve(output)], { cwd: stage, stdio: 'inherit' });
} finally {
    rmSync(stage, { recursive: true, force: true });
}
