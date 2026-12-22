import { describe, expect, it } from 'vitest';
import { parseDeclarativeTheme } from '../declarative-theme-schema';
import blank from '../../../../app/theme/blank/theme';
import carbon from '../../../../app/theme/carbon/theme';
import cyberpunk from '../../../../app/theme/cyberpunk/theme';
import glass from '../../../../app/theme/liquid-glass/theme';
import material from '../../../../app/theme/material/theme';
import retro from '../../../../app/theme/retro/theme';

describe('built-in declarative fields', () => {
    it.each([blank, carbon, cyberpunk, glass, material, retro])('accepts $name', (theme) => {
        const fields = JSON.parse(
            JSON.stringify(theme, (key, value) => {
                if (key === 'behavior' || key === 'customComponents') return undefined;
                // Vite resolves Cyberpunk’s relative bundled assets to file URLs in Node.
                if (key === 'image' && typeof value === 'string' && value.startsWith('file:')) {
                    return './assets/' + value.split('/').pop();
                }
                return value;
            })
        );
        expect(parseDeclarativeTheme(fields)).toEqual(fields);
    });
});
