import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { HostAuthority } from '../../src/index.ts';
import { fixture, owner, enroll, keys, toggles, binding } from './fixture.ts';

test('claim requires peer possession and explicit matching host consent, rejects substitution and reuse', (t) => {
    const { store } = fixture(t);
    const authority = new HostAuthority(store);
    const i = authority.createPairingInvitation({ agentIds: ['binding'] });
    const peer = keys();
    const claim = peer.claim(i);
    assert.equal(i.verificationCode, '');
    assert.deepEqual(store.listDevices(), []);
    assert.throws(() => authority.submitPairingClaim({ ...claim, signature: keys().claim(i).signature }));
    const pending = authority.submitPairingClaim(claim);
    assert.match(pending.verificationCode, /^\d{3}-\d{3}$/);
    assert.deepEqual(store.listDevices(), []);
    assert.throws(() => authority.submitPairingClaim(keys().claim(i)));
    const confirm = { invitationId: i.invitationId, confirmedCode: pending.verificationCode };
    assert.throws(() => authority.approvePairingOnHost({ ...confirm, confirmedCode: 'wrong' }));
    pending.scope.admin = true;
    const d = authority.approvePairingOnHost(confirm);
    assert.deepEqual(d.scope, { chat: true, approve: false, admin: false });
    assert.throws(() => authority.approvePairingOnHost(confirm));
    assert.throws(() => authority.submitPairingClaim(claim));
});
test('expired and generation-fenced invitations cannot authorize a peer', (t) => {
    const { store, advance } = fixture(t);
    const auth = new HostAuthority(store);
    const peer = keys();
    const invite = () => auth.createPairingInvitation({ agentIds: ['binding'], ttlMs: 100 });
    const first = invite();
    const second = auth.submitPairingClaim(peer.claim(invite()));
    advance(100);
    assert.throws(() => auth.submitPairingClaim(peer.claim(first)));
    assert.throws(() =>
        auth.approvePairingOnHost({ invitationId: second.invitationId, confirmedCode: second.verificationCode }),
    );
    const third = invite();
    store.setPaused(true);
    store.setPaused(false);
    assert.throws(() => auth.submitPairingClaim(peer.claim(third)));
});
test('signatures bind payload, host, agent, thread, scope, nonce and generation, ignoring server assertions', (t) => {
    const { store, thread, reopen } = fixture(t);
    const { authority, request } = enroll(store);
    const signed = request({ threadId: thread.id });
    for (const instanceEnabled of [false, true])
        for (const userEnabled of [false, true]) {
            store.setToggles({ instanceEnabled, userEnabled });
            assert.throws(() => authority.authorizeRequest(signed));
        }
    store.setToggles(toggles);
    const current = store.getHostState().hostGeneration;
    // A disabled relay fences all prior requests and grants.
    assert.throws(() => authority.authorizeRequest(signed));
    const active = enroll(store);
    const good = active.request({ threadId: thread.id });
    store.createBinding({ ...binding('other'), hostGeneration: current });
    const otherThread = store.createThread(owner, { bindingId: 'other', title: 'Other' });
    for (const patch of [
        { hostId: 'other' },
        { agentId: 'other' },
        { threadId: otherThread.id },
        { permission: 'approve' as const },
        { permission: 'admin' as const },
        { timestamp: 45_000 },
        { hostGeneration: 0 },
    ]) {
        assert.throws(() => authority.authorizeRequest(active.request(patch)));
    }
    assert.throws(() => authority.authorizeRequest({ ...good, payload: 'changed' }));
    const forged = {
        ...good,
        deviceId: 'administrator',
        serverApproved: true,
        scope: { admin: true },
        isLocal: true,
    };
    assert.throws(() => authority.authorizeRequest(forged));
    assert.equal(authority.authorizeRequest(good).deviceId, good.deviceId);
    assert.throws(() => authority.authorizeRequest(good), /replayed_request/);
    assert.throws(() => new HostAuthority(reopen()).authorizeRequest(good), /replayed_request/);
});
test('remote stop tears down sessions and grants without touching local approvals or prompts', (t) => {
    const { store, approval, queue } = fixture(t);
    store.setToggles(toggles);
    const { authority, device, request } = enroll(store);
    authority.authorizeRequest(request());
    const other = new HostAuthority(store);
    const invitation = other.createPairingInvitation({ agentIds: ['binding'] });
    const queued = queue();
    const a = approval();
    let closed = 0;
    authority.trackSession(device, () => {
        closed++;
    });
    authority.stopAllRemoteAccess();
    assert.equal(closed, 1);
    assert.equal(store.getHostState().hostRemoteEnabled, false);
    store.setToggles(toggles);
    assert.throws(() => authority.authorizeRequest(request()));
    assert.throws(() => other.submitPairingClaim(keys().claim(invitation)), /invitation_unavailable/);
    assert.equal(store.getHostState().hostGeneration, queued.hostGeneration);
    assert.equal(store.getTurn(owner, queued.requestId).state, 'stored');
    assert.equal(store.getApproval(owner, a.approvalId).status, 'pending');
});
test('key revocation survives restart and restoration of a previous database on this host', (t) => {
    const f = fixture(t);
    f.store.setToggles(toggles);
    const { device, peer, request } = enroll(f.store);
    const proof = request();
    const host = f.store.getHostState();
    const dbPath = f.store.databasePath;
    f.close();
    const snapshot = readFileSync(dbPath);
    const live = new HostAuthority(f.reopen());
    live.authorizeRequest(proof);
    live.removeDevice(device.deviceId);
    for (const rollback of [false, true]) {
        f.close();
        if (rollback) writeFileSync(dbPath, snapshot);
        const db = f.reopen();
        assert.equal(db.getHostState().hostPublicKeyPem, host.hostPublicKeyPem);
        assert.equal(db.isRevoked(device.keyFingerprint), true);
        const auth = new HostAuthority(db);
        db.setToggles(toggles);
        assert.throws(() => auth.authorizeRequest(proof));
        const i = auth.createPairingInvitation({ agentIds: ['binding'] });
        assert.throws(() => auth.submitPairingClaim(peer.claim(i)));
    }
});
test('a fenced but unrevoked key requires a new claim and explicit host confirmation', (t) => {
    const { store } = fixture(t);
    store.setToggles(toggles);
    const { authority, device, peer, request } = enroll(store);
    authority.authorizeRequest(request());
    authority.stopAllRemoteAccess();
    store.setToggles(toggles);
    assert.throws(() => authority.authorizeRequest(request()));
    const i = authority.createPairingInvitation({ agentIds: ['binding'] });
    const pending = authority.submitPairingClaim(peer.claim(i));
    const fresh = authority.approvePairingOnHost({
        invitationId: i.invitationId,
        confirmedCode: pending.verificationCode,
    });
    assert.notEqual(fresh.deviceId, device.deviceId);
    assert.equal(authority.authorizeRequest(request({ deviceId: fresh.deviceId })).deviceId, fresh.deviceId);
});

test('binding and device fences are independent, and host pause keeps enrollment', (t) => {
    const f = fixture(t);
    const { store } = f;
    store.setToggles(toggles);
    store.createBinding(binding('b'));
    const a = f.approval();
    const other = store.createThread(owner, { bindingId: 'b', title: 'B' });
    const turn = store.storeTurn(owner, {
        threadId: other.id,
        hostGeneration: 1,
        bindingGeneration: 1,
        idempotencyKey: 'b',
        userText: 'B',
    }).turn;
    store.markDispatched(owner, turn.requestId);
    const approval = { ...a, approvalId: 'b', threadId: other.id, bindingId: 'b', requestId: turn.requestId };
    store.createApproval(owner, approval);
    const one = enroll(store),
        two = enroll(store);
    const stale = one.request();
    store.setBindingStatus(owner, 'binding', 'paused');
    assert.equal(store.getHostState().hostGeneration, 1);
    assert.equal(store.getBinding(owner, 'binding').bindingGeneration, 2);
    assert.equal(store.getBinding(owner, 'b').bindingGeneration, 1);
    assert.equal(store.getApproval(owner, a.approvalId).status, 'cancelled');
    assert.equal(store.getApproval(owner, 'b').status, 'pending');
    assert.equal(store.resolveLocalApprovalOnce(owner, approval).status, 'allowed_once');
    store.appendEvent(owner, {
        type: 'message.complete',
        role: 'assistant',
        content: 'still running',
        messageId: 'b',
        eventId: 'b',
        timestamp: 1000,
        threadId: other.id,
        bindingId: 'b',
        requestId: turn.requestId,
    });
    store.markCompleted(owner, turn.requestId);
    store.setBindingStatus(owner, 'binding', 'connected');
    assert.throws(() => one.authority.authorizeRequest(stale));
    one.authority.authorizeRequest(one.request());
    one.authority.updateDeviceScope(one.device.deviceId, { chat: true, admin: false, approve: true }, ['binding']);
    assert.throws(() => one.authority.authorizeRequest(one.request()));
    one.authority.authorizeRequest(one.request({ deviceGeneration: 2 }));
    one.authority.removeDevice(one.device.deviceId);
    two.authority.authorizeRequest(two.request());
    store.setPaused(true);
    store.setPaused(false);
    assert.equal(store.getHostState().hostGeneration, 2);
    assert.throws(() => two.authority.authorizeRequest(two.request()));
    two.authority.authorizeRequest(two.request({ hostGeneration: 2 }));
    assert.equal(store.listDevices().filter((d) => d.revokedAt === undefined).length, 1);
});

test('a database rollback cannot undo remote stop or invalidate the local binding', (t) => {
    const f = fixture(t);
    f.store.setToggles(toggles);
    const { request } = enroll(f.store);
    const proof = request();
    const path = f.store.databasePath;
    f.close();
    const snapshot = readFileSync(path);
    new HostAuthority(f.reopen()).stopAllRemoteAccess();
    f.close();
    writeFileSync(path, snapshot);
    const store = f.reopen();
    assert.equal(store.getHostState().hostRemoteEnabled, false);
    assert.equal(store.requireActiveBinding(owner, 'binding').hostGeneration, 1);
    store.setToggles(toggles);
    assert.throws(() => new HostAuthority(store).authorizeRequest(proof));
});
