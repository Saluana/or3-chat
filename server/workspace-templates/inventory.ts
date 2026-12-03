import type { H3Event } from 'h3';
import type { SessionContext } from '../../shared/hooks/hook-domain-types';
import { getWorkspaceSettingsStore } from '../admin/stores/registry';
import { getEnabledPlugins } from '../admin/plugins/workspace-plugin-store';
import { SitePluginPolicyStore } from '../admin/plugins/site-policy';
import { listInstalledExtensions } from '../admin/extensions/extension-manager';
import { PluginPackagePointerStore } from '../admin/plugins/package-pointer-store';
import { connectorAccess } from '../connectors/access';
import { openCatalog, openSettings } from '../connectors/store';

// Only public service addresses can travel between unrelated accounts.
// Never serialize an operator's custom endpoint, path token, or OAuth configuration.
const portableServices = new Set([
    'https://learn.microsoft.com/api/mcp',
    'https://mcp.notion.com/mcp',
    'https://mcp.linear.app/mcp',
    'https://mcp.asana.com/v2/mcp',
]);
export async function templatePlugins(event: H3Event, workspace: string) {
    const enabled = await getEnabledPlugins(getWorkspaceSettingsStore(event), workspace);
    return eligibleTemplatePlugins(enabled);
}
export async function eligibleTemplatePlugins(ids: string[]) {
    if (!ids.length) return [];
    const [extensions, policies, managed] = await Promise.all([
        listInstalledExtensions(),
        new SitePluginPolicyStore().list(),
        new PluginPackagePointerStore().listPluginIds(),
    ]);
    return ids.flatMap((id) => {
        const policy = policies.find((row) => row.pluginId === id);
        if (policy)
            return policy.catalogVisible
                ? [
                      {
                          id,
                          label: policy.approvedRelease.display.name,
                          description: policy.approvedRelease.display.summary,
                          release: policy.approvedRelease.packageTreeSha256,
                      },
                  ]
                : [];
        const installed = extensions.find((row) => row.kind === 'plugin' && row.id === id);
        return installed &&
            !('manifestVersion' in installed && installed.manifestVersion === 2) &&
            !managed.includes(id)
            ? [
                  {
                      id,
                      label: installed.name,
                      description: installed.description ?? '',
                      release: 'source:' + installed.version,
                  },
              ]
            : [];
    });
}
export async function templateConnectors(event: H3Event, session: SessionContext) {
    const { value } = await openCatalog(openSettings(event, connectorAccess(session)));
    return value
        .filter((row) => !row.retired && portableServices.has(row.url) && !row.issuer && !row.clientId)
        .map((row) => ({
            id: row.id,
            name: row.name,
            url: row.url,
            signIn: row.anonymous ? ('none' as const) : ('members' as const),
        }));
}
