import { inspectV2Package as inspectSdkPackage } from '../../../packages/plugin-sdk/src/cli/inspect';
import { checkV2PackageConformance } from '../check-v2-package-conformance';

export type { InspectCommandResult } from '../../../packages/plugin-sdk/src/cli/inspect';

export function inspectV2Package(input: string, options: { readonly repoRoot?: string } = {}) {
    return inspectSdkPackage(input, options, checkV2PackageConformance);
}
