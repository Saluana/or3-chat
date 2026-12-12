import { loadPackageDescriptors } from '../utils/plugins/setup/load-descriptors';

/** Read costs from the exact immutable package, including when no public listing exists. */
export async function packageCosts(packagePath: string) {
    const { policy } = await loadPackageDescriptors({
        extensionsBaseDir: packagePath,
        packagePath,
    });
    const notes = policy?.connections.map((connection) => connection.externalCost?.trim()).filter(Boolean);
    return notes?.length
        ? [...new Set(notes)].join(' · ').slice(0, 500)
        : 'Outside costs are not specified. Check the provider’s terms before use.';
}
