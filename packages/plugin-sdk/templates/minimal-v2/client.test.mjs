import { createPluginTestHost } from '@or3/plugin-sdk/testing';
import plugin from './client.mjs';
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));

test('scaffolded package ships a V2 manifest', () => {
    const manifest = JSON.parse(readFileSync(resolve(root, 'or3.manifest.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(2);
    expect(manifest.kind).toBe('plugin');
    expect(typeof manifest.id).toBe('string');
    expect(manifest.trust).toBe('trusted-host');
});

test('the trusted starter activates with only its declared grants', async () => {
    const host = createPluginTestHost({ approvedGrants: plugin.manifest.requestedGrants });
    expect((await host.install(plugin)).ok).toBe(true);
    expect(host.snapshot().hookCount).toBe(1);
    await host.disable();
    expect(host.snapshot().hookCount).toBe(0);
});
