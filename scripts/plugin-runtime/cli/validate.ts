import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import {
    checkV2PackageConformance,
    type V2ConformanceResult,
} from '../check-v2-package-conformance';
import { assertPackageRoot, materializePackTree, repoRootFromCli } from './shared';

export interface ValidateCommandResult {
    readonly root: string;
    readonly result: V2ConformanceResult;
    readonly exitCode: number;
}

export async function validateV2Package(
    packageRoot: string,
    options: { readonly repoRoot?: string } = {}
): Promise<ValidateCommandResult> {
    const root = assertPackageRoot(packageRoot);
    const packRoot = resolve(root, '.or3-pack-validate');
    let result: V2ConformanceResult;
    try {
        // Review the package this source would produce, not the raw directory
        // (which contains tests, build outputs and symlinked dev dependencies).
        materializePackTree(root, packRoot);
        result = await checkV2PackageConformance(packRoot, {
            repoRoot: options.repoRoot ?? repoRootFromCli(),
            mode: 'source',
        });
    } finally {
        rmSync(packRoot, { recursive: true, force: true });
    }
    return {
        root,
        result,
        exitCode: result.status === 'nonconformant' ? 1 : 0,
    };
}

// The checkout reviewer adds host-specific checks; both entry points print the same report.
export { formatValidationReport } from '../../../packages/plugin-sdk/src/cli/validate';
