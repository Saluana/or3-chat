import { parse } from 'postcss';
import type { Plugin } from 'vite';

const colorMixSupport = /^\(\s*color\s*:\s*color-mix\(in lab,\s*red,\s*red\)\s*\)$/;

export function unwrapColorMix(css: string): string {
    if (!css.includes('@supports') || !css.includes('color-mix(in lab,')) return css;
    const root = parse(css);
    root.walkAtRules('supports', rule => {
        if (colorMixSupport.test(rule.params) && rule.nodes) {
            rule.replaceWith(...rule.nodes);
        }
    });
    return root.toString();
}

export function unwrapColorMixPlugin(): Plugin {
    return {
        name: 'or3:unwrap-color-mix',
        apply: 'build',
        applyToEnvironment: environment => environment.config.consumer === 'client',
        generateBundle: {
            order: 'pre',
            handler(_output, bundle) {
                for (const asset of Object.values(bundle)) {
                    if (asset.type !== 'asset' || !asset.fileName.endsWith('.css')) continue;
                    const css = typeof asset.source === 'string' ? asset.source : new TextDecoder().decode(asset.source);
                    const result = unwrapColorMix(css);
                    if (result !== css) asset.source = result;
                }
            },
        },
    };
}
