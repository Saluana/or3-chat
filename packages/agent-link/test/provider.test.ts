import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryNetwork, runHostChecks, runProviderChecks, serveProviderChecks } from '../test-kit/index.ts';

test('the memory provider passes the provider test set', async () => {
    const network = new MemoryNetwork();
    const served = await serveProviderChecks(network.host());
    const results = await runProviderChecks({ device: network.device, route: served.route, cut: () => network.cut() });
    await served.stop();
    const host = await runHostChecks(() => network.host('second'), network.device);
    assert.deepEqual([...results, ...host].filter(({ ok, skipped }) => !ok || skipped), []);
    assert.equal(results.length, 13);
    assert.equal(host.length, 1);
});

test('the test set notices a provider that breaks the rules', async () => {
    for (const fault of ['corrupt', 'repeat', 'reorder', 'drop'] as const) {
        const network = new MemoryNetwork();
        const served = await serveProviderChecks(network.host());
        network[fault](3, 'to device');
        const [result] = await runProviderChecks({ device: network.device, route: served.route }, (name) => name.startsWith('5 MB'));
        assert.equal(result?.ok, false, fault);
        network.cut();
        await served.stop();
    }
});
