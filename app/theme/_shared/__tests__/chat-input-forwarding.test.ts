import { describe, expect, it } from 'vitest';
import { getComposerShell } from '../composer-shell';
import { CORE_APP_COMPONENT_DEFAULTS, createThemeComponentMap } from '../theme-components-registry';
import type { ThemeDefinition } from '../types';

describe('built-in chat inputs', () => {
    it.each([
        ['blank', 'blank2'], ['carbon', 'carbon'], ['material', 'm3'],
        ['liquid-glass', 'liquid-glass2'], ['retro', null], ['cyberpunk', null],
    ] as const)('%s keeps the core composer and selects its layout', async (name, prefix) => {
        const theme: ThemeDefinition = (await import(`../../${name}/theme.ts`)).default;
        expect(createThemeComponentMap(name, theme.customComponents)['chat-input'])
            .toBe(CORE_APP_COMPONENT_DEFAULTS['chat-input']);
        expect(getComposerShell(name)).toEqual(prefix ? {
            shellClass: `${prefix}-chat-shell`,
            dropperClass: `${prefix}-chat-dropper`,
            compactWidth: true,
        } : null);
    });

    it('leaves unrecognized themes at full width', () => {
        expect(getComposerShell('constructor')).toBeNull();
    });
});
