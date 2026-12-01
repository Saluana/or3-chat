export const CONNECTOR_TOOL_PREFIX = 'or3_connector_';
export const DEVICE_CONNECTOR_TOOL_PREFIX = 'or3_device_mcp_';

export function isDeviceConnectorToolName(name: string): boolean {
    return name.startsWith(DEVICE_CONNECTOR_TOOL_PREFIX) && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(name.slice(DEVICE_CONNECTOR_TOOL_PREFIX.length));
}

export const CONNECTOR_GRANT_PREFIX = 'or3_connector_grant_';
