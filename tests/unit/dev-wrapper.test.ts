import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('dev wrapper script wiring', () => {
    const pkg = JSON.parse(
        readFileSync(join(process.cwd(), 'package.json'), 'utf-8')
    ) as {
        scripts: Record<string, string>;
    };

    it('routes `dev:ssr` through the cross-platform wrapper', () => {
        const script = pkg.scripts['dev:ssr'];
        expect(script).toContain('tsx scripts/cli/dev.ts');
        expect(script).toContain('--or3-ssr');
        expect(script).toContain('--host 127.0.0.1');
        expect(script).toContain('--port 3000');
        expect(script).not.toMatch(/\bnuxt\s+dev\b/);
        expect(script).not.toContain('bun');
    });

    it('keeps a fresh source checkout independent of sibling repositories', () => {
        const firstPartyVersions = JSON.parse(
            readFileSync(
                join(
                    process.cwd(),
                    'packages/create-or3-chat/first-party-versions.json'
                ),
                'utf-8'
            )
        ) as Record<string, string>;
        const dependencies = JSON.parse(
            readFileSync(join(process.cwd(), 'package.json'), 'utf-8')
        ).dependencies as Record<string, string>;

        for (const [name, version] of Object.entries(firstPartyVersions)) {
            if (name in dependencies) {
                expect(dependencies[name]).toBe(version);
            }
        }
    });
});
