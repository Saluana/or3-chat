import { describe, expect, it } from 'vitest';
import { satisfies, validRange } from 'semver';
import {
    isValidVersionRange,
    satisfiesVersionRange,
} from '../../packages/plugin-sdk/src/semver-range';

const malformed = ['02.3.0', '2.3.0-rc.01', '2.3.0-rc..1', '2.3.0+build.', '9007199254740992.0.0'];

const versions = [
    ...malformed,
    '2.3.0-01a+001',
    '0.0.0',
    '0.3.0',
    '1.0.0',
    '1.2.3',
    '2.0.0',
    '2.1.0',
    '3.0.0',
    '2.0.0-beta.1',
    '2.5.7',
    '0.1.0',
    '2.0.5',
    '2.0.0+build.1',
    '1.9.9',
    '2.0.0-rc.1',
];

const ranges = [
    ...malformed,
    '2.3.0-01a',
    '*',
    'x.x.x',
    '>*',
    '2.x.3',
    '^2.x.3',
    '* - 2.0',
    '2.0 - *',
    '1.2-beta - *',
    '1.2.x-beta - *',
    '',
    '2.0.0',
    '^2.0.0',
    '~2.0.0',
    '^0.3.0',
    '>=1.2.3 <3.0.0',
    '2',
    '2.0',
    '2.x',
    '1.2.3 - 2.3.4',
    '^3.0.0',
    '~2.1.0',
    '>=2.0.0',
    '>2.0.0',
    '<=2.0.0',
    '<2.0.0',
    '1.x || >=2.5.0',
    '^0.0',
    '>=2.0.0-beta.0',
    'garbage',
    'latest',
    '~2.0',
    '>= 2.0.0 < 3.0.0',
    '>=2.0.0 <3.0.0',
    '^ 2.0.0',
    '>= 1.0.0',
    '< 2.0.0',
    '2.0.0+build.1',
    '2.0.0 - 2.1.0',
    '1.0.0 || >=2.0.0 <3.0.0',
    '=2.0.0',
    '>1.0.0 <=2.0.0',
    '~ 1.2.3',
    '~> 2.0',
    '~>1.2.3',
    '^2.0.0-rc.1',
];

describe('first-party semver range evaluator', () => {
    it('agrees with semver on range validity', () => {
        for (const range of ranges) {
            expect(
                isValidVersionRange(range),
                `validity of "${range}"`
            ).toBe(validRange(range) !== null);
        }
    });

    it('agrees with semver on version satisfaction', () => {
        for (const range of ranges) {
            if (validRange(range) === null) continue;
            for (const version of versions) {
                expect(
                    satisfiesVersionRange(version, range),
                    `"${version}" in "${range}"`
                ).toBe(satisfies(version, range));
            }
        }
    });
});
