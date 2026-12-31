import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    type ContributionSurfaceSelection,
    createContributionSurfaceSelection,
    getContributionSurfaceSelection,
    initializeContributionSurfaceSelection,
} from '../contribution-surface-selection';
import {
    createServerContributionSurfaceSelection,
    getServerContributionSurfaceSelection,
    initializeServerContributionSurfaceSelection,
} from '~~/server/utils/plugins/contribution-surface-selection';
import { PLUGIN_CONTRIBUTION_SURFACES } from '~~/shared/plugins/contribution-surfaces';

function expectSelection(selection: ContributionSurfaceSelection, expected: string[]) {
    expect(selection.listSelected()).toEqual(expected);
    const active = PLUGIN_CONTRIBUTION_SURFACES.filter(id => selection.isSelected(id));
    expect(active.sort()).toEqual(expected);
}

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
        const client = initializeContributionSurfaceSelection(['header-actions', 'pane-apps']);
        expect(getContributionSurfaceSelection().listSelected()).toEqual(['header-actions', 'pane-apps']);

        vi.stubEnv('OR3_PLUGIN_CONTRIBUTION_V2_SURFACES', '');
        expect(getServerContributionSurfaceSelection()).toBe(server);
        expect(initializeServerContributionSurfaceSelection([])).toBe(server);
        expect(initializeContributionSurfaceSelection([])).toBe(client);
    });

    it.each([
        ['client', createContributionSurfaceSelection],
        ['server', createServerContributionSurfaceSelection],
    ] as const)('keeps an immutable, normalized %s allowlist', (_, createSelection) => {
        const configured = ['server-tools', ' header-actions ', ' server-tools ', 'invalid'];
        const selection = createSelection(configured);
        configured.splice(0, configured.length, 'message-actions');

        expect(Object.isFrozen(selection)).toBe(true);
        expect(Object.isFrozen(selection.listSelected())).toBe(true);
        expectSelection(selection, ['header-actions', 'server-tools']);
    });

    it('selects each surface independently and rolls back to an empty selection', () => {
        for (const surface of PLUGIN_CONTRIBUTION_SURFACES) {
            expectSelection(createContributionSurfaceSelection([surface]), [surface]);
        }
        expectSelection(createContributionSurfaceSelection([]), []);
    });
});
