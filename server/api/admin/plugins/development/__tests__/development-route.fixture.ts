import { vi } from 'vitest';
import { adminEvent, type AdminRequest } from '../../__tests__/admin-route.fixture';

const eligibilityMock = vi.hoisted(() => vi.fn());

vi.mock('../../../../../admin/workspace-target', () => ({
    resolveAdminWorkspaceTarget: () => 'ws-1',
}));
vi.mock('../../../../../utils/plugins/development/development-eligibility', () => ({
    developmentIneligibilityHelp: (code: string) => code,
    resolvePluginDevelopmentEligibility: () => eligibilityMock(),
}));

export function resetDevelopmentHost() {
    eligibilityMock.mockReset().mockReturnValue({ eligible: true, reasons: [], profileRoot: '/tmp/profile' });
}

export function developmentEvent(input: Pick<AdminRequest, 'body' | 'parts'>) {
    return adminEvent({ ...input, admin: { principal: { kind: 'super_admin', username: 'admin' } } });
}

export { eligibilityMock };
