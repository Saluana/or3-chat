import { expect, it } from 'vitest';
import { compatibleShopRelease, shopHostBlockers } from '../host-compatibility';

const manifest = {
    id: 'org.sample', version: '1.0.0', trust: 'trusted-host' as const,
    engines: { or3: '^0.3.0', pluginApi: '^2.1.0' },
    requestedGrants: ['tools.register.client', 'chat.tool.card', 'ai.provider', 'jobs.background'],
    dependencies: { required: [{ id: 'org.other', range: '*', features: [] }], optional: [] },
};
it.each(['image', 'video'])('accepts the current %s host and identifies missing features separately from dependencies', kind => {
    const required = ['or3-trusted-host-v2', 'or3-openrouter-' + kind + '-v1'];
    expect(shopHostBlockers({ ...manifest, features: { required, optional: ['future'] } })).toEqual([]);
    expect(shopHostBlockers({ ...manifest, features: { required: [...required, 'future'], optional: [] } }))
        .toMatchObject([{ code: 'unsupported-required-feature', expected: 'future' }]);
});

it('checks installed dependency versions and features during review', () => {
    const plugin = {
        ...manifest, features: { required: [], optional: [] },
        dependencies: { required: [{ id: 'org.other', range: '^2.0.0', features: ['cards'] }], optional: [] },
    };
    const check = (version: string, features: string[]) =>
        shopHostBlockers(plugin, [{ id: 'org.other', version, features }]);
    expect(check('1.0.0', ['cards'])).toMatchObject([{ code: 'dependency-version-mismatch' }]);
    expect(check('2.0.0', [])).toMatchObject([{ code: 'dependency-feature-mismatch' }]);
    expect(check('2.0.0', ['cards'])).toEqual([]);
});

it('limits fallback to three checked releases and preserves a pinned or blocked selection', async () => {
    const calls: string[] = [];
    const read = async (version: string) => {
        calls.push(version);
        if (version === 'bad') throw Error('invalid signature');
        const required = version === '1' ? [] : ['future'];
        return { manifest: { ...manifest, features: { required, optional: [] } } };
    };
    expect((await compatibleShopRelease('5', ['4', '3', '2', '1'], read)).version).toBe('5');
    expect(calls).toEqual(['5', '4', '3', '2']);
    expect((await compatibleShopRelease('2', [], read)).version).toBe('2');
    expect((await compatibleShopRelease('2', ['1'], read)).version).toBe('1');
    await expect(compatibleShopRelease('3', ['bad', '1'], read)).rejects.toThrow('invalid signature');
    expect(calls.at(-1)).toBe('bad');
});
