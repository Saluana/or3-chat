// The connector shares code with the web app in ../agent-link. That code is compiled into dist too, so
// the published package and the copy inside the Mac app need nothing from outside their own folder.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const link = resolve(root, '../agent-link');
const temporary = mkdtempSync(join(root, '.build-'));
const output = join(temporary, 'output');
const dist = join(output, 'agent-connector/src');
try {
    const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    execFileSync(process.execPath, [compiler, '-p', join(root, 'tsconfig.build.json'), '--outDir', output], { stdio: 'inherit' });
    const shared = join(output, 'agent-link');
    // Compiled WebAssembly and its loader sit next to the TypeScript that uses them.
    for (const folder of ['src', 'iroh-web/dist']) {
        if (existsSync(join(link, folder))) cpSync(join(link, folder), join(shared, folder), {
            recursive: true,
            filter: (path) => !path.endsWith('.ts') || path.endsWith('.d.ts'),
        });
    }
    renameSync(shared, join(dist, 'agent-link'));
    for (const path of readdirSync(dist, { recursive: true })) {
        if (path.startsWith('agent-link' + sep) || !['.js', '.ts'].includes(extname(path))) continue;
        const file = join(dist, path);
        const prefix = (relative(dirname(file), dist) || '.') + '/agent-link/';
        const text = readFileSync(file, 'utf8');
        const fixed = text.replace(/(['"])(?:\.\.\/)+agent-link\//g, (_match, quote) => quote + prefix);
        if (fixed !== text) writeFileSync(file, fixed);
    }
    rmSync(join(root, 'dist'), { recursive: true, force: true });
    renameSync(dist, join(root, 'dist'));
} finally {
    rmSync(temporary, { recursive: true, force: true });
}
