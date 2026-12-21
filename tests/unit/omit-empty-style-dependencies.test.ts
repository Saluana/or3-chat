import { expect, it } from 'vitest';
import { pruneEmptyStyles } from '../../plugins/vite-omit-empty-style-dependencies';

it.each(['\n', '\n/*$vite$:1*/', '   /*$vite$:2*/  ', new TextEncoder().encode('/*$vite$:12*/')])(
    'preserves standalone assets and removes chunk-referenced empty styles for %s', source => {
        const chunk = () => ({
            type: 'chunk' as const,
            viteMetadata: {
                importedCss: new Set(['startup.css', 'theme.css']),
                importedAssets: new Set(['!~{03H}~.js', 'logo.svg']),
            },
        });
        const bundle = {
            a: chunk(), b: chunk(),
            'startup.css': { type: 'asset', source },
            'orphan.css': { type: 'asset', source },
            'theme.css': { type: 'asset', source: '.a{color:red}/*$vite$:1*/' },
            'logo.svg': { type: 'asset', source: '' },
        } as const;
        pruneEmptyStyles(bundle);
        expect(Object.keys(bundle)).toEqual(['a', 'b', 'orphan.css', 'theme.css', 'logo.svg']);
        for (const { viteMetadata } of [bundle.a, bundle.b]) {
            expect([...viteMetadata.importedCss]).toEqual(['theme.css']);
            expect([...viteMetadata.importedAssets]).toEqual(['logo.svg']);
        }
    }
);
