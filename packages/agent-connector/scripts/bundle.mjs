// Makes a folder that runs by itself with only Node: node scripts/bundle.mjs <new folder>
// Run it after a build, on the system it is for, because iroh's library is different for each one.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const target = process.argv[2] && resolve(process.argv[2]);
if (!target || existsSync(target)) {
    console.error('Usage: node scripts/bundle.mjs <new folder>');
    process.exit(1);
}
mkdirSync(target, { recursive: true });
for (const name of ['dist', 'package.json', 'npm-shrinkwrap.json', 'README.md', 'LICENSE'])
    cpSync(join(root, name), join(target, name), { recursive: true });
execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: target, stdio: 'inherit' });
