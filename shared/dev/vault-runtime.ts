import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

// @or3/secrets 0.1.3 checks the exact Bun version. Keep its CLI independent
// of the launcher, including when the launcher runs under Node via tsx.
export function vaultRuntime(): string {
    const { arch, platform } = process;
    if (!['linux', 'darwin'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
        throw new Error('Local vault setup requires macOS or Linux on x64 or arm64.');
    }
    const machine = arch === 'arm64' ? 'aarch64' : 'x86_64';
    const musl = platform === 'linux' && existsSync(`/lib/ld-musl-${machine}.so.1`);
    const cpu = arch === 'arm64' ? 'aarch64' : 'x64';
    const name = `@oven/bun-${platform}-${cpu}${musl ? '-musl' : ''}${arch === 'x64' ? '-baseline' : ''}`;
    try {
        return createRequire(import.meta.url).resolve(`${name}/bin/bun`);
    } catch (cause) {
        throw new Error(`Missing local vault runtime ${name}. Run bun install with optional dependencies enabled.`, { cause });
    }
}
