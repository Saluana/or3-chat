// Run after npm run build. Isolate npm's cache and extract a real consumer package.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const cwd = resolve(import.meta.dirname, '../..');
const temp = mkdtempSync(join(import.meta.dirname, '.pack-'));
const env = { ...process.env, npm_config_cache: join(temp, 'cache') };
const run = (command, args, dir = cwd) =>
    execFileSync(command, args, { encoding: 'utf8', cwd: dir, env, stdio: ['ignore', 'pipe', 'inherit'] });
try {
    const [manifest] = JSON.parse(run('npm', ['pack', '--dry-run', '--json']));
    const files = manifest.files.map((file) => file.path);
    for (const expected of [
        'dist/cli.js',
        'dist/index.d.ts',
        'dist/runtime/connector-runtime.js',
        'README.md',
    ])
        assert.ok(files.includes(expected));
    assert.ok(!files.some((file) => /^(test|src)\//.test(file)));
    const filename = run('npm', ['pack', '--silent', '--pack-destination', temp]).trim();
    const root = join(temp, 'node_modules/@or3/agent-connector');
    mkdirSync(root, { recursive: true });
    run('tar', ['-xzf', join(temp, filename), '-C', root, '--strip-components=1']);
    assert.match(run(process.execPath, [join(root, 'dist/cli.js'), '--help'], temp), /or3-agent-connector start/);
    writeFileSync(
        join(temp, 'smoke.mts'),
        `
import {ConnectorRuntime,JournalStore,LoopbackConnectorServer} from '@or3/agent-connector';
import {safeErrors} from '@or3/agent-connector/contracts';
import {SqliteChannelPersistencePort} from '@or3/agent-connector/storage';
import {HostAuthority} from '@or3/agent-connector/trust';
import {ConnectorRuntime as Runtime} from '@or3/agent-connector/runtime';
import {LoopbackConnectorServer as Server} from '@or3/agent-connector/server';
if(Runtime!==ConnectorRuntime || Server!==LoopbackConnectorServer || !safeErrors.agent_error || !HostAuthority || !SqliteChannelPersistencePort) throw Error('exports');
const store=new JournalStore({dataDir:'testdata'});
const runtime=new Runtime({store,detection:{env:{},homeDir:process.cwd()}});
try {
    await runtime.start();
    if(!(await runtime.detectCatalog()).some(c=>c.agentKey==='simulated')) throw Error('catalog');
} finally {
    await runtime.close();
    store.close();
}
`,
    );
    run(process.execPath, ['smoke.mts'], temp);
    writeFileSync(
        join(temp, 'tsconfig.json'),
        JSON.stringify({
            compilerOptions: { strict: true, noEmit: true, module: 'NodeNext', target: 'ES2023', types: ['node'] },
            include: ['smoke.mts'],
        }),
    );
    const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    execFileSync(process.execPath, [compiler, '-p', 'tsconfig.json'], { cwd: temp, stdio: 'inherit' });
    console.log(
        'Verified',
        files.length,
        'packed files, CLI, ESM entrypoints, catalog and consumer declarations.',
    );
} finally {
    rmSync(temp, { recursive: true, force: true });
}
