// Only workspace-facing routes. Never expose admin installation, a caller-supplied
// URL, or plugin server handlers. Each route retains its normal Mac authorization.
export const pluginRoutes = {
    'plugins.access': ['GET', 'plugins/access'],
    'plugins.manifest': ['GET', 'plugins/runtime-manifest'],
    'plugins.library': ['GET', 'shop/library'],
    'plugins.recommended': ['GET', 'shop/recommended'],
    'plugins.catalog': ['GET', 'shop/catalog'],
    'plugins.shelf': ['GET', 'shop/shelves/:id'],
    'plugins.details': ['GET', 'shop/plugins/:id'],
    'plugins.get': ['POST', 'shop/plugins/:id/get'],
    'plugins.enable': ['POST', 'shop/plugins/:id/enable'],
    'plugins.disable': ['POST', 'shop/plugins/:id/disable'],
    'plugins.hide': ['POST', 'shop/plugins/:id/hide'],
    'plugins.connections': ['GET', 'plugins/connections'],
    'plugins.connect': ['POST', 'plugins/connections'],
    'plugins.testConnection': ['POST', 'plugins/connections/test'],
    'plugins.plan': ['GET', 'plugins/:id/setup-plan'],
    'plugins.values': ['POST', 'plugins/:id/setup-values'],
    'plugins.sample': ['GET', 'plugins/:id/sample'],
    'plugins.firstAction': ['POST', 'plugins/:id/first-action'],
    'plugins.activate': ['POST', 'plugins/isolation/activation'],
    'plugins.revoke': ['DELETE', 'plugins/isolation/activation'],
    'plugins.capability': ['POST', 'plugins/isolation/capability'],
    'plugins.asset': ['GET', 'plugins/packages/:id/:digest/:entry'],
} as const;
export type PluginOperation = keyof typeof pluginRoutes;
export const pluginOperations = Object.keys(pluginRoutes) as PluginOperation[];
