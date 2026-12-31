import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    getContributionSurfaceSelection,
    initializeContributionSurfaceSelection,
} from '../contribution-surface-selection';
import {
    getServerContributionSurfaceSelection,
    initializeServerContributionSurfaceSelection,
} from '~~/server/utils/plugins/contribution-surface-selection';

describe('contribution surface startup selection', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
    });

    it('keeps client early reads provisional and server environment fallback sticky', () => {
        vi.stubGlobal('__or3ContributionSurfaceSelection', undefined);
        vi.stubGlobal('__or3ServerContributionSurfaceSelection', undefined);
        vi.stubEnv('OR3_PLUGIN_CONTRIBUTION_V2_SURFACES', 'server-tools, server-tools ,invalid');

        expect(getContributionSurfaceSelection().listSelected()).toEqual([]);
        const server = getServerContributionSurfaceSelection();
        expect(server.listSelected()).toEqual(['server-tools']);
        const configured = ['pane-apps', ' header-actions ', 'pane-apps', 'invalid'];
        const client = initializeContributionSurfaceSelection(configured);
        configured.length = 0;
        expect(Object.isFrozen(client)).toBe(true);
        expect(Object.isFrozen(client.listSelected())).toBe(true);
        expect(getContributionSurfaceSelection().listSelected()).toEqual(['header-actions', 'pane-apps']);
        expect(client.isSelected('header-actions')).toBe(true);
        expect(client.isSelected('server-tools')).toBe(false);

        vi.stubEnv('OR3_PLUGIN_CONTRIBUTION_V2_SURFACES', '');
        expect(getServerContributionSurfaceSelection()).toBe(server);
        expect(initializeServerContributionSurfaceSelection([])).toBe(server);
        expect(initializeContributionSurfaceSelection([])).toBe(client);
    });
});
