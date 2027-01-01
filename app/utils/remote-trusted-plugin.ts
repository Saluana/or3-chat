import { sha256Identity } from '~~/shared/plugins/digest';
import type { PackageV2PluginDescriptor } from '~~/shared/plugins/runtime-descriptor';
import { trustedWorkspaceSite } from '~~/shared/remote-access/trusted-plugins';
import { pluginFetch } from './remote-plugin-api';

// Only the verified workspace pipe can fetch a Mac's package. Import those same
// bytes against the host's existing Vue/SDK import map, never a Cloud API URL.
export async function importRemoteTrustedModule(
    url: string, descriptor: PackageV2PluginDescriptor, signal: AbortSignal, isCurrent: () => boolean,
): Promise<unknown> {
    const client = descriptor.artifact.client;
    if (!trustedWorkspaceSite(location.origin) || descriptor.trust !== 'trusted-host' ||
        client?.isolation !== 'host' || client.entry !== descriptor.artifact.clientEntry) {
        throw new Error('Trusted plugin unavailable for this connection');
    }
    const response = await pluginFetch(url, { signal });
    if (!response.ok) throw new Error('Trusted plugin entry unavailable');
    const bytes = await response.arrayBuffer();
    if (await sha256Identity(bytes) !== client.digest || signal.aborted || !isCurrent()) {
        throw new Error('Trusted plugin entry changed');
    }
    const src = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
    try { return await import(/* @vite-ignore */ src) as unknown; }
    finally { URL.revokeObjectURL(src); }
}
