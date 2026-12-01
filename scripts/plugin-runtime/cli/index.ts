#!/usr/bin/env bun
import { requireArg, runPackageCommand } from '../../../packages/plugin-sdk/src/cli/package-commands';
import { createV2Package } from './create';
import { inspectV2Package } from './inspect';
import { CLI_NAME, printJson } from './shared';
import { validateV2Package } from './validate';

function usage(): string {
    return `Usage: bun run ${CLI_NAME} -- <command> [options]

Commands:
  create --id <plugin-id> --dir <path> [--name <display-name>]
  validate <package-root>
  test <package-root> [-- <test-args...>]
  build <package-root>
  pack <package-root> [--out <pack-dir>] [--archive <archive-path>]
  inspect <package-root-or-archive>
`;
}

async function main(argv: string[]): Promise<number> {
    const [command, ...rest] = argv;
    if (!command || command === '-h' || command === '--help') {
        process.stdout.write(usage());
        return command ? 0 : 1;
    }

    switch (command) {
        case 'create': {
            const created = createV2Package({
                pluginId: requireArg(rest, '--id'),
                directory: requireArg(rest, '--dir'),
                name: rest.includes('--name') ? requireArg(rest, '--name') : undefined,
            });
            printJson({ status: 'created', ...created });
            return 0;
        }
        default: {
            const code = await runPackageCommand(command, rest, {
                validate: validateV2Package,
                inspect: inspectV2Package,
                packBuildOutput: false,
            });
            if (code !== undefined) return code;
            process.stderr.write(`Unknown command: ${command}\n${usage()}`);
            return 1;
        }
    }
}

if (import.meta.main) {
    main(process.argv.slice(2))
        .then((code) => {
            process.exitCode = code;
        })
        .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            process.stderr.write(`[${CLI_NAME}] ${message}\n`);
            process.exitCode = 1;
        });
}

export { main as runPluginRuntimeCli };
