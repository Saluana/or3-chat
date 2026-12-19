import { deflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

const jsonExpression = /JSON\.parse\(("(?:[^"\\]|\\.)*")\)/;

/** Compress data, never executable code. Keep the original JSON parser and
 * export shape, including frozen roots, own __proto__ keys and negative zero. */
export function compactGeneratedDataPlugin(): Plugin {
    let debug = false;
    return {
        name: 'or3:compact-generated-data',
        apply: 'build',
        enforce: 'pre',
        applyToEnvironment: (environment) => environment.config.consumer === 'client',
        configResolved(config) { debug = Boolean(config.build.sourcemap); },
        transform(source, id) {
            if (debug) return null;
            const path = id.replaceAll('\\', '/').replaceAll(/%2F/gi, '/');
            if (!/\/(?:node_modules\/@shikijs\/(?:langs|themes)\/dist|or3\/theme-icons)\/[^/]+\.mjs$/.test(path)) return null;
            const match = source.match(jsonExpression);
            if (!match?.[1] || match[1].length < 2048) return null;
            const json = JSON.parse(match[1]) as string;
            const encoded = deflateRawSync(json, { level: 9 }).toString('base64');
            if (encoded.length + 220 >= match[1].length) return null;
            const inflater = fileURLToPath(import.meta.resolve('fflate/browser'));
            const unpack = `JSON.parse(new TextDecoder().decode(__or3_inflate(Uint8Array.from(atob("${encoded}"),c=>c.charCodeAt(0)))))`;
            return {
                code: `import { inflateSync as __or3_inflate } from ${JSON.stringify(inflater)};\n` +
                    source.replace(jsonExpression, () => unpack),
                map: null,
            };
        },
    };
}
