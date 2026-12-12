import { useState } from '#imports';
import type { ShopConnectorSettings } from '~~/shared/shop/listings';

/** A service the Shop asks the Connectors page to add, or one to open, in the workspace where it was asked. The page clears it. */
export type ConnectorIntent = { workspaceId: string | undefined } & ({ add: { name: string } & ShopConnectorSettings } | { openId: string });
export const useConnectorIntent = () => useState<ConnectorIntent | null>('connector-intent', () => null);
