import { describe, expect, it } from 'vitest';
import { chargeRule, FREE_TO_USERS_LICENSE as FTU, licenseAlternatives } from '../license';

// Cases L1–L5 in planning/or3-shop/failure-cases.md.
describe('chargeRule', () => {
    it.each<[string, string | undefined, string]>([
        ['MIT', undefined, 'allowed'],
        ['mit', undefined, 'allowed'],
        ['MIT AND Apache-2.0', undefined, 'allowed'],
        ['(MIT)', undefined, 'allowed'],
        // The older spelling OR3's own marketplace tools use.
        ['GPL-3.0', undefined, 'allowed'],
        ['LGPL-2.1+', undefined, 'allowed'],
        // L1
        [FTU, undefined, 'must-be-free'],
        [FTU.toLowerCase(), undefined, 'must-be-free'],
        [`(${FTU})`, undefined, 'must-be-free'],
        [`MIT AND ${FTU}`, undefined, 'must-be-free'],
        [`(MIT OR Apache-2.0) AND ${FTU}`, undefined, 'must-be-free'],
        [`(MIT OR Apache-2.0) AND ${FTU}`, 'MIT', 'must-be-free'],
        // L2
        [`MIT OR ${FTU}`, undefined, 'needs-confirmation'],
        [`MIT OR ${FTU}`, 'MIT', 'allowed'],
        [`MIT OR ${FTU}`, FTU, 'must-be-free'],
        // L3
        [`MIT AND ${FTU}`, 'MIT', 'must-be-free'],
        // AND binds tighter than OR.
        [`Apache-2.0 OR MIT AND ${FTU}`, 'Apache-2.0', 'allowed'],
        [`Apache-2.0 OR MIT AND ${FTU}`, `MIT AND ${FTU}`, 'must-be-free'],
        // A choice must be one the developer offered.
        ['MIT OR Apache-2.0', undefined, 'needs-confirmation'],
        ['MIT OR Apache-2.0', 'BSD-3-Clause', 'needs-confirmation'],
        // L4
        ['LicenseRef-Acme-1.0', undefined, 'needs-confirmation'],
        ['MIT AND LicenseRef-Acme-1.0', undefined, 'needs-confirmation'],
        ['GPL-2.0-only WITH Classpath-exception-2.0', undefined, 'needs-confirmation'],
        ['NOASSERTION', undefined, 'needs-confirmation'],
        ['UNLICENSED', undefined, 'needs-confirmation'],
        ['', undefined, 'needs-confirmation'],
        // L5
        ['MIT AND', undefined, 'needs-confirmation'],
        ['(MIT', undefined, 'needs-confirmation'],
        [`MIT AND (${FTU}`, undefined, 'must-be-free'],
        [Array(12).fill('(MIT OR ISC)').join(' AND '), undefined, 'needs-confirmation'],
        [`${Array(12).fill('(MIT OR ISC)').join(' AND ')} AND ${FTU}`, undefined, 'must-be-free'],
    ])('%s choosing %s is %s', (expression, choice, expected) => {
        expect(chargeRule(expression, choice)).toBe(expected);
    });

    it('lists each choice the developer offers once', () => {
        expect(licenseAlternatives('MIT OR (Apache-2.0 AND ISC) OR MIT')).toEqual(['MIT', 'Apache-2.0 AND ISC']);
        expect(licenseAlternatives('MIT AND')).toBeNull();
    });
});
