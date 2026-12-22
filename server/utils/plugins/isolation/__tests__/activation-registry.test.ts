import { beforeEach, describe, expect, it } from 'vitest';
import type { PluginGrantReviewSnapshot } from '~~/shared/plugins/grant-review';
import {
    clearHostActivationsForTests,
    registerHostActivation,
    resolveHostActivation,
    revokeHostActivation,
    revokeHostActivationsForPlugin,
    revokeHostActivationsForPluginWorkspace,
    revokeHostActivationsForUser,
    revokeHostActivationsForUserWorkspace,
    revokeHostActivationsForWorkspace,
} from '../activation-registry';
import {
    MAX_ACTIVATIONS,
    clearAllActivationAdmissionsForTests,
    getActivationAdmissionStats,
    tryAdmitActivationCall,
} from '../activation-admission';

import { getRetainedSelectionAuthority } from '../../setup/selection-authority-registry';

function grants(): PluginGrantReviewSnapshot {
    return {
        requestedGrants: ['network.http'],
        approvedGrants: ['network.http'],
        revision: 'g1',
        status: 'current',
        authoritySha256: null,
        packageDigest: 'sha256-test',
    };
}

function mint(input: {
    readonly pluginId?: string;
    readonly workspaceId?: string;
    readonly userId?: string;
    readonly ttlMs?: number;
}) {
    return registerHostActivation({
        pluginId: input.pluginId ?? 'example.plugin',
        workspaceId: input.workspaceId ?? 'ws-1',
        userId: input.userId ?? 'user-1',
        packageDigest: 'sha256-test',
        grants: grants(),
        ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
    });
}

/**
 * Activation lifecycle (workstream 3): stale handles fail closed, teardown
 * aborts in-flight capability work, and scope revocation covers disable,
 * update, workspace switch and logout.
 */
describe('host activation registry lifecycle', () => {
    beforeEach(() => {
        clearHostActivationsForTests();
        clearAllActivationAdmissionsForTests();
    });

    it('refuses a full host before evicting anyone else and reclaims expired slots', () => {
        const first = mint({ userId: 'user0' });
        for (let i = 1; i < MAX_ACTIVATIONS; i++) mint({ userId: 'user' + i });
        expect(() => mint({ userId: 'unique' })).toThrow('activation limit');
        expect(resolveHostActivation(first.activationId).ok).toBe(true);
        expect(getRetainedSelectionAuthority(first, first.generation)).not.toBeNull();
        expect(revokeHostActivation(first.activationId, 'disable')).toBe(true);
        mint({ userId: 'temporary', ttlMs: 0 });
        expect(mint({ userId: 'unique' }).userId).toBe('unique');
    });

    it('isolates noisy users while retaining multiple tabs and their selection authorities', () => {
        const victim = mint({ userId: 'other' });
        const first = mint({});
        for (let i = 0; i < 512; i++) mint({});
        const last = mint({ pluginId: 'second' });
        expect(resolveHostActivation(first.activationId).ok).toBe(false);
        expect(resolveHostActivation(victim.activationId).ok).toBe(true);
        expect(getRetainedSelectionAuthority(victim, victim.generation)).not.toBeNull();
        expect(revokeHostActivationsForUser('user-1', 'logout')).toContain(last.activationId);
        expect(revokeHostActivation(last.activationId, 'again')).toBe(false);
    });

    it('aborts in-flight calls when the activation is revoked mid-call', () => {
        const record = mint({});
        const admitted = tryAdmitActivationCall(record.activationId, {
            requestId: 'rpc-1',
            method: 'ai.complete',
            params: {},
        });
        expect(admitted.ok).toBe(true);
        let aborted = false;
        if (admitted.ok) {
            admitted.controller.signal.addEventListener('abort', () => {
                aborted = true;
            });
        }

        expect(revokeHostActivation(record.activationId, 'plugin-disabled')).toBe(true);
        expect(aborted).toBe(true);
        expect(getActivationAdmissionStats(record.activationId)).toMatchObject({
            inFlight: 0,
            seen: 0,
        });
        expect(resolveHostActivation(record.activationId)).toMatchObject({
            ok: false,
            code: 'activation-revoked',
        });
    });

    it('clears admission state when an activation expires', () => {
        let now = Date.now();
        const record = registerHostActivation({
            pluginId: 'example.plugin', workspaceId: 'ws-1', userId: 'user-1',
            packageDigest: 'sha256-test', grants: grants(), ttlMs: 60_000, now: () => now,
        });
        expect(getRetainedSelectionAuthority(record, record.generation))
            .not.toBeNull();
        // Seed admission state before the expiry is observed.
        const admitted = tryAdmitActivationCall(record.activationId, {
            requestId: 'rpc-1',
            method: 'ai.models',
            params: {},
        });
        expect(admitted.ok).toBe(true);

        now += 60_001;
        expect(resolveHostActivation(record.activationId, { now: () => now })).toMatchObject({
            ok: false,
            code: 'activation-expired',
        });
        expect(getRetainedSelectionAuthority(record, record.generation))
            .toBeNull();
        expect(getActivationAdmissionStats(record.activationId)).toMatchObject({
            inFlight: 0,
            seen: 0,
        });
    });

    it('revokes one plugin everywhere on package promotion', () => {
        const first = mint({ pluginId: 'a.plugin', workspaceId: 'ws-1' });
        const second = mint({ pluginId: 'a.plugin', workspaceId: 'ws-2' });
        const other = mint({ pluginId: 'b.plugin', workspaceId: 'ws-1' });

        const revoked = revokeHostActivationsForPlugin(
            'a.plugin',
            'selected-package-changed'
        );
        expect(new Set(revoked)).toEqual(
            new Set([first.activationId, second.activationId])
        );
        expect(resolveHostActivation(first.activationId)).toMatchObject({
            ok: false,
            code: 'activation-revoked',
        });
        expect(resolveHostActivation(second.activationId)).toMatchObject({
            ok: false,
            code: 'activation-revoked',
        });
        expect(resolveHostActivation(other.activationId).ok).toBe(true);
    });

    it('revokes one plugin in one workspace on disable', () => {
        const disabled = mint({ pluginId: 'a.plugin', workspaceId: 'ws-1' });
        const samePluginOtherWorkspace = mint({
            pluginId: 'a.plugin',
            workspaceId: 'ws-2',
        });
        const otherPlugin = mint({ pluginId: 'b.plugin', workspaceId: 'ws-1' });

        revokeHostActivationsForPluginWorkspace('a.plugin', 'ws-1', 'plugin-disabled');
        expect(resolveHostActivation(disabled.activationId)).toMatchObject({
            ok: false,
            code: 'activation-revoked',
        });
        expect(resolveHostActivation(samePluginOtherWorkspace.activationId).ok).toBe(true);
        expect(resolveHostActivation(otherPlugin.activationId).ok).toBe(true);
    });

    it('revokes one user in one workspace on switch without stopping others', () => {
        const leaver = mint({ workspaceId: 'ws-1', userId: 'user-1' });
        const sameWorkspaceOtherUser = mint({ workspaceId: 'ws-1', userId: 'user-2' });
        const sameUserOtherWorkspace = mint({ workspaceId: 'ws-2', userId: 'user-1' });

        revokeHostActivationsForUserWorkspace('user-1', 'ws-1', 'workspace-switch');
        expect(resolveHostActivation(leaver.activationId)).toMatchObject({
            ok: false,
            code: 'activation-revoked',
        });
        expect(resolveHostActivation(sameWorkspaceOtherUser.activationId).ok).toBe(true);
        expect(resolveHostActivation(sameUserOtherWorkspace.activationId).ok).toBe(true);
    });

    it('revokes a whole workspace and a whole user', () => {
        const switched = mint({ workspaceId: 'ws-1', userId: 'user-1' });
        const otherWorkspace = mint({ workspaceId: 'ws-2', userId: 'user-1' });
        revokeHostActivationsForWorkspace('ws-1', 'workspace-switch');
        expect(resolveHostActivation(switched.activationId)).toMatchObject({
            ok: false,
            code: 'activation-revoked',
        });
        expect(resolveHostActivation(otherWorkspace.activationId).ok).toBe(true);

        const loggedOut = mint({ workspaceId: 'ws-2', userId: 'user-1' });
        const otherUser = mint({ workspaceId: 'ws-2', userId: 'user-2' });
        revokeHostActivationsForUser('user-1', 'logout');
        expect(resolveHostActivation(loggedOut.activationId)).toMatchObject({
            ok: false,
            code: 'activation-revoked',
        });
        expect(resolveHostActivation(otherUser.activationId).ok).toBe(true);
    });
});
