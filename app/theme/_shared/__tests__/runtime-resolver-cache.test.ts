import { describe, it, expect, beforeEach, vi } from 'vitest';
import { compileOverridesRuntime } from '../runtime-compile';
import { RuntimeResolver } from '../runtime-resolver';
import type { CompiledTheme } from '../types';

describe('RuntimeResolver Caching', () => {
    const mockTheme: CompiledTheme = {
        name: 'test-theme',
        cssVariables: '',
        overrides: [
            {
                component: 'button',
                props: { variant: 'solid' },
                selector: 'button',
                specificity: 1,
            },
            {
                component: 'input',
                attributes: [
                    { attribute: 'type', operator: '=', value: 'text' },
                ],
                props: { color: 'gray' },
                selector: 'input[type="text"]',
                specificity: 10,
            },
        ],
    };

    let resolver: RuntimeResolver;

    beforeEach(() => {
        resolver = new RuntimeResolver(mockTheme);
    });

    it('resolves changed attributes on the same live element', () => {
        const element = document.createElement('input');
        element.type = 'text';
        const params = { component: 'input', element, isNuxtUI: true };
        expect(resolver.resolve(params).props.color).toBe('gray');
        element.type = 'password';
        expect(resolver.resolve(params).props.color).toBeUndefined();
    });

});

it('interns empty props across themes and sorts only unsorted input', () => {
    const overrides = compileOverridesRuntime({ button: { class: 'base' }, 'button.chat': { class: 'chat' } });
    const sort = vi.spyOn(Array.prototype, 'sort');
    const first = new RuntimeResolver({ name: 'a', cssVariables: '', overrides });
    const count = sort.mock.calls.length;
    const second = new RuntimeResolver({ name: 'b', cssVariables: '', overrides: [...overrides].reverse() });
    sort.mockRestore();
    expect(count).toBe(0);
    const empty = first.resolve({ component: 'input' }).props;
    expect(Object.isFrozen(empty)).toBe(true);
    expect(second.resolve({ component: 'span' }).props).toBe(empty);
    expect(second.resolve({ component: 'button', context: 'chat' }).props.class).toBe('base chat');
});

it('requires an exact empty attribute value', () => {
    const overrides = compileOverridesRuntime({ 'button[title=""]': { class: 'empty' } });
    const resolver = new RuntimeResolver({ name: 'empty', cssVariables: '', overrides });
    const element = document.createElement('button');
    const resolve = () => resolver.resolve({ component: 'button', element }).props.class;
    expect(resolve()).toBeUndefined();
    element.title = '';
    expect(resolve()).toBe('empty');
    element.title = 'present';
    expect(resolve()).toBeUndefined();
});
