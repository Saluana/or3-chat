import { beforeEach, describe, expect, it } from 'vitest';
import {
    clearHostActivationsForTests,
    registerHostActivation,
    revokeHostActivation,
} from '../../isolation/activation-registry';
import { getRetainedSelectionAuthority } from '../selection-authority-registry';

const scope = {
    pluginId: 'example.plugin',
    workspaceId: 'ws_1',
    userId: 'member_1',
    packageDigest: null,
};
const grants = {
    requestedGrants: [], approvedGrants: [], revision: 'r1',
    status: 'current' as const, authoritySha256: null, packageDigest: null,
};

describe('retained selection handle authorities', () => {
    beforeEach(clearHostActivationsForTests);

    it('preserves handles within their activation and releases them on teardown', () => {
        expect(getRetainedSelectionAuthority(scope)).toBeNull();
        const first = registerHostActivation({ ...scope, grants });
        const authority = getRetainedSelectionAuthority(scope, first.generation)!;
        const handle = authority.mint({ kind: 'document', contextId: 'doc_1' });
        expect(authority.resolve(handle.handleId, scope)).toMatchObject({ status: 'resolved' });

        const second = registerHostActivation({ ...scope, grants });
        const latest = getRetainedSelectionAuthority(scope)!;
        expect(latest.generation).toBe(second.generation);
        expect(latest.resolve(handle.handleId, scope)).toMatchObject({ status: 'denied' });
        expect(getRetainedSelectionAuthority({ ...scope, pluginId: 'other.plugin' }, first.generation)).toBeNull();
        expect(getRetainedSelectionAuthority({ ...scope, workspaceId: 'ws_2' }, first.generation)).toBeNull();

        revokeHostActivation(first.activationId, 'disabled');
        expect(getRetainedSelectionAuthority(scope, first.generation)).toBeNull();
        expect(getRetainedSelectionAuthority(scope)?.generation).toBe(second.generation);
    });
});
