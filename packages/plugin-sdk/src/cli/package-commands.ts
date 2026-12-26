import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildV2Package } from './build';
import type { InspectCommandResult } from './inspect';
import { packV2Package } from './pack';
import { printJson } from './shared';
import { sourceInputs } from './source-inputs';
import { testV2Package } from './test';
import { formatValidationReport, type ValidateCommandResult } from './validate';

export function requireArg(args: string[], flag: string): string {
    const index = args.indexOf(flag);
    if (index < 0 || !args[index + 1]) {
        throw new Error(`Missing required ${flag}`);
    }
    return args[index + 1]!;
}

export async function runPackageCommand(
    command: string,
    rest: string[],
    options: {
        validate: (root: string, inputs?: ReadonlySet<string> | null) => Promise<ValidateCommandResult>;
        inspect: (root: string) => Promise<InspectCommandResult>;
        packBuildOutput: boolean;
    }
): Promise<number | undefined> {
    switch (command) {
        case 'validate': {
            const root = rest[0];
            if (!root) throw new Error('validate requires <package-root>');
            const inputs = rest.includes('--development') ? sourceInputs(root, { development: true }) : undefined;
            const report = await options.validate(root, inputs);
            process.stdout.write(formatValidationReport(report));
            return report.exitCode;
        }
        case 'test': {
            const root = rest[0];
            if (!root) throw new Error('test requires <package-root>');
            const separator = rest.indexOf('--');
            const extra = separator >= 0 ? rest.slice(separator + 1) : [];
            const result = testV2Package(root, { args: extra });
            return result.exitCode;
        }
        case 'build': {
            const root = rest[0];
            if (!root) throw new Error('build requires <package-root>');
            const inputs = rest.includes('--development') ? sourceInputs(root, { development: true }) : undefined;
            const result = await buildV2Package(root, { inputs });
            printJson({
                status: 'built',
                sourceRoot: result.sourceRoot,
                buildRoot: result.buildRoot,
                files: result.files,
                digest: result.pack.verification.digest,
                packRoot: result.pack.packRoot,
            });
            return 0;
        }
        case 'pack': {
            const root = rest[0];
            if (!root) throw new Error('pack requires <package-root>');
            const packRoot = options.packBuildOutput ? resolve(root, 'dist') : root;
            if (options.packBuildOutput && !existsSync(resolve(packRoot, 'or3.manifest.json'))) {
                throw new Error('Missing build output. Run `or3-plugin build <package-root>` before packing.');
            }
            const out = rest.includes('--out') ? requireArg(rest, '--out') : undefined;
            const archive = rest.includes('--archive')
                ? requireArg(rest, '--archive')
                : undefined;
            const result = await packV2Package(packRoot, {
                generatedOutput: options.packBuildOutput,
                outputDirectory: out ?? (options.packBuildOutput ? resolve(root, '.or3-pack') : undefined),
                archivePath: archive,
            });
            printJson({
                status: 'packed',
                sourceRoot: result.sourceRoot,
                packRoot: result.packRoot,
                files: result.files,
                digest: result.verification.digest,
                manifestDigest: result.verification.manifestDigest,
                archivePath: result.archivePath,
            });
            return 0;
        }
        case 'inspect': {
            const root = rest[0];
            if (!root) throw new Error('inspect requires <package-root>');
            const result = await options.inspect(resolve(root));
            printJson(result);
            return 0;
        }
    }
}
