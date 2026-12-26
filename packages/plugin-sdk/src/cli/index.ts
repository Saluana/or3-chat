import {
    qualifyCandidateDirectory,
    createV2Candidate,
    verifyCandidateDirectory,
} from '../candidate';
import { requireArg, runPackageCommand } from './package-commands';
import { createV2Package } from './create';
import { resolveDevHost, runDevHost } from './dev';
import { inspectV2Package } from './inspect';
import { checkMarketplace } from './marketplace-check';
import { vendorSdk } from './vendor-sdk';
import { printJson } from './shared';
import { validateV2Package } from './validate';

function usage(): string {
    return `Usage: or3-plugin <command> [options]

Commands:
  create --id <plugin-id> --dir <path> --sdk-source <local-tarball-or-directory> [--name <display-name>] [--template <name>]
  dev [package-root] [--host <or3-checkout>] [--port <port>]
  validate <package-root> [--development]
  marketplace-check [package-root]
  vendor-sdk <package-root> --sdk-source <local-tarball>
  test <package-root> [-- <test-args...>]
  build <package-root> [--development]
  pack <package-root> [--out <pack-dir>] [--archive <archive-path>] (consumes <package-root>/dist; build first)
  inspect <package-root-or-archive>
  candidate <package-root> --out <candidate-dir> [--development]
  candidate --verify <candidate-dir> [--inventory]
  candidate --qualify <package-root> --candidate <candidate-dir>

Candidate outputs (package.zip, source.zip, receipt.json) are immutable once
written: testing and submission verify and consume them without rebuilding.

Templates:
  portable-v1   isolated-client package conformant with or3-portable-client-v1 (default)
  minimal-v2    trusted-host V2 package scaffold
`;
}

export async function runPluginCli(argv: readonly string[]): Promise<number> {
    const [command, ...rest] = argv;
    if (!command || command === '-h' || command === '--help') {
        process.stdout.write(usage());
        return command ? 0 : 1;
    }

    switch (command) {
        case 'dev': {
            const root = rest[0] && !rest[0].startsWith('--') ? rest[0] : '.';
            const host = resolveDevHost(root, rest.includes('--host') ? requireArg(rest, '--host') : undefined);
            return runDevHost(root, host, rest.includes('--port') ? requireArg(rest, '--port') : undefined);
        }
        case 'create': {
            const created = createV2Package({
                pluginId: requireArg(rest, '--id'),
                withToolCard: rest.includes('--with-tool-card'),
                directory: requireArg(rest, '--dir'),
                sdkSource: requireArg(rest, '--sdk-source'),
                name: rest.includes('--name')
                    ? requireArg(rest, '--name')
                    : undefined,
                template: rest.includes('--template')
                    ? requireArg(rest, '--template')
                    : undefined,
            });
            printJson({ status: 'created', ...created });
            return 0;
        }
        case 'marketplace-check': {
            const report = await checkMarketplace(rest[0] ?? '.');
            printJson(report);
            return report.status === 'ready' ? 0 : 1;
        }
        case 'vendor-sdk': {
            const root = rest[0];
            if (!root || root.startsWith('--')) throw new Error('vendor-sdk requires <package-root> --sdk-source <local-tarball>');
            printJson({ status: 'vendored', ...vendorSdk(root, requireArg(rest, '--sdk-source')) });
            return 0;
        }
        case 'candidate': {
            if (rest.includes('--verify')) {
                const directory = requireArg(rest, '--verify');
                const verified = await verifyCandidateDirectory(directory);
                printJson({
                    status: 'verified',
                    candidateDirectory: verified.candidateDirectory,
                    receiptSha256: verified.receiptSha256,
                    pluginId: verified.receipt.pluginId,
                    version: verified.receipt.version,
                    ...(rest.includes('--inventory') ? {
                        packageFiles: verified.packageFiles,
                        sourceFiles: verified.sourceFiles,
                    } : {}),
                });
                return 0;
            }
            if (rest.includes('--qualify')) {
                const root = requireArg(rest, '--qualify');
                const directory = requireArg(rest, '--candidate');
                const qualified = await qualifyCandidateDirectory(root, directory);
                printJson({
                    status: 'qualified',
                    candidateDirectory: qualified.candidateDirectory,
                    receiptSha256: qualified.receiptSha256,
                    pluginId: qualified.receipt.pluginId,
                    version: qualified.receipt.version,
                });
                return 0;
            }
            const root = rest[0];
            if (!root || root.startsWith('--')) {
                throw new Error('candidate requires <package-root> --out <candidate-dir>');
            }
            const out = requireArg(rest, '--out');
            const created = await createV2Candidate(root, {
                outputDirectory: out,
                development: rest.includes('--development'),
                // Receipts leave the machine. Keep private checkout paths out.
                command: 'or3-plugin candidate . --out <candidate>' + (rest.includes('--development') ? ' --development' : ''),
            });
            printJson({
                status: 'candidate-created',
                candidateDirectory: created.candidateDirectory,
                packagePath: created.packagePath,
                sourcePath: created.sourcePath,
                receiptPath: created.receiptPath,
                receipt: created.receipt,
                excludedSecrets: created.excludedSecrets,
                excludedFiles: created.excludedFiles,
            });
            return 0;
        }
        default: {
            const code = await runPackageCommand(command, rest, {
                validate: validateV2Package,
                inspect: inspectV2Package,
                packBuildOutput: true,
            });
            if (code !== undefined) return code;
            process.stderr.write(`Unknown command: ${command}\n${usage()}`);
            return 1;
        }
    }
}
