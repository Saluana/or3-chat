import { expect, it } from 'vitest';
import { parseSelector } from '../compiler-core';

it.each(['data-context', 'data-id'])('requires exact matches for %s', attribute => {
    for (const operator of ['~=', '|=', '^=', '$=', '*=']) {
        expect(() => parseSelector(`button[${attribute}${operator}"chat"]`)).toThrow(/exact equality/);
    }
    expect(() => parseSelector(`button[${attribute}]`)).toThrow(/exact equality/);
});

it('distinguishes empty values from presence matchers', () => {
    expect(parseSelector('button[attr=""]').attributes).toEqual([
        { attribute: 'attr', operator: '=', value: '' },
    ]);
});
