import { expect, it } from 'vitest';
import { matchesDecisionModel } from '../decision-model';

it.each([
    ['~typesafe/jev-latest', 'typesafe/jev-1.14-20261014'],
    ['~perplexity/pplx-decider-latest', 'perplexity/pplx-decider-v1.2-20261016'],
    ['~perplexity/pplx-decider-flash-latest', 'perplexity/pplx-decider-flash-v1.3'],
    ['~liquid/d1-latest', 'liquid/d1.3'],
    ['~liquid/d1-ultra-latest', 'liquid/d1.3-ultra'],
    ['~vendor/family-latest', 'vendor/family-2'],
])('accepts %s resolved to %s', (requested, resolved) => {
    expect(matchesDecisionModel(resolved, requested)).toBe(true);
});

it.each([
    ['~typesafe/jev-latest', 'other/jev-1.14'],
    ['~typesafe/jev-latest', 'typesafe/jev-1.14-20261014-extra'],
    ['~perplexity/pplx-decider-latest', 'perplexity/pplx-decider-flash-v1.3'],
    ['~liquid/d1-latest', 'liquid/d1.3-ultra'],
    ['~liquid/d1-ultra-latest', 'liquid/d1.3'],
    ['typesafe/jev-1.14', 'typesafe/jev-1.15'],
])('rejects substitution of %s with %s', (requested, resolved) => {
    expect(matchesDecisionModel(resolved, requested)).toBe(false);
});
