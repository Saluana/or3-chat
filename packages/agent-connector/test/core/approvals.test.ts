import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { fixture, enroll, owner, toggles } from './fixture.ts';
import { isApprovalRequest, sanitizeUntrustedTextBoundary } from '../../src/index.ts';

test('no clients at expiry, closed even on the exact deadline', (t) => {
    const { approval, advance, store } = fixture(t);
    const a = approval();
    advance(100);
    assert.throws(() => store.resolveLocalApprovalOnce(owner, a));
    assert.equal(store.getApproval(owner, a.approvalId).status, 'expired');
    assert.equal(store.getNeedsYouItems(owner).length, 0);
});
test('opposing taps through independent SQLite handles produce one decision and one receipt', async (t) => {
    const { approval, dataDir, store, thread } = fixture(t);
    const a = approval();
    const barrier = new SharedArrayBuffer(4);
    const workers = ['yes', 'no'].map(
        (optionId) =>
            new Worker(new URL('./decision-worker.ts', import.meta.url), {
                workerData: { dataDir, owner, decision: { ...a, optionId }, barrier },
            }),
    );
    try {
        const ready = await Promise.all(workers.map((worker) => once(worker, 'message')));
        assert.deepEqual(ready, [['ready'], ['ready']]);
        const replies = workers.map((worker) => once(worker, 'message'));
        const gate = new Int32Array(barrier);
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        const outcomes = (await Promise.all(replies)).flat();
        assert.equal(outcomes.filter((r) => r === 'closed').length, 1);
        const result = store.getApproval(owner, a.approvalId).status;
        assert.ok(result === 'allowed_once' || result === 'denied');
        assert.ok(outcomes.includes(result));
        assert.equal(store.listEvents(owner, thread.id).filter((e) => e.type === 'approval.resolved').length, 1);
    } finally {
        await Promise.all(workers.map((worker) => worker.terminate()));
    }
});
test('changed operation, missing device scope, stale generation, cancellation and unknown option fail closed', (t) => {
    const { store, approval } = fixture(t);
    const a = approval();
    store.setToggles(toggles);
    const { device } = enroll(store);
    assert.throws(() => store.resolveApprovalOnce(owner, a, device.deviceId));
    for (const patch of [
        { action: 'other' },
        { target: 'other' },
        { hostGeneration: 2 },
        { optionId: 'grant_always' },
    ]) {
        assert.throws(() => store.resolveLocalApprovalOnce(owner, { ...a, ...patch }));
    }
    store.markCancelled(owner, a.requestId);
    assert.equal(store.getApproval(owner, a.approvalId).status, 'cancelled');
    assert.throws(() => store.resolveLocalApprovalOnce(owner, a));
    const b = approval();
    store.setToggles({ userEnabled: false });
    assert.throws(() => store.resolveLocalApprovalOnce(owner, b));
});
test('only typed choices resolve, questions never become approvals', (t) => {
    const { store, approval, thread } = fixture(t);
    const q = approval('question');
    const a = approval();
    assert.deepEqual(
        store
            .getNeedsYouItems(owner)
            .map((i) => i.kind)
            .sort(),
        ['approval', 'question'],
    );
    assert.ok(store.listEvents(owner, thread.id).some((e) => e.type === 'question.prompt'));
    assert.equal(isApprovalRequest({ ...q, options: a.options }), false);
    assert.throws(() => store.resolveLocalApprovalOnce(owner, { ...q, optionId: 'yes' }));
    assert.equal(store.resolveLocalApprovalOnce(owner, q).status, 'answered');
    assert.equal(sanitizeUntrustedTextBoundary(JSON.stringify(a)).type, 'chat');
    assert.throws(() => sanitizeUntrustedTextBoundary(a));
    assert.equal(store.getApproval(owner, a.approvalId).status, 'pending');
    store.setToggles(toggles);
    const { device } = enroll(store, { chat: false, approve: true, admin: false });
    const decision = store.resolveApprovalOnce(owner, a, device.deviceId);
    assert.equal(decision.status, 'allowed_once');
    assert.equal(decision.resolvedByDeviceId, device.deviceId);
});

test('long multiline display titles normalize before validation while the exact target stays intact', (t) => {
    const { store, approval, queue } = fixture(t);
    const original = approval();
    const turn = queue();
    store.markDispatched(owner, turn.requestId);
    const request = {
        ...original,
        approvalId: 'long',
        requestId: turn.requestId,
        action: ' Review\n  operation\r\n' + 'a'.repeat(800),
        target: 'two\nlines',
    };
    store.createApproval(owner, request);
    const shown = store.getApproval(owner, 'long');
    assert.equal(shown.action.length, 512);
    assert.match(shown.action, /^Review operation a+$/);
    assert.equal(shown.target, request.target);
    assert.throws(() => store.resolveLocalApprovalOnce(owner, { ...shown, optionId: 'yes', target: 'two lines' }));
    assert.equal(store.resolveLocalApprovalOnce(owner, { ...shown, optionId: 'yes' }).status, 'allowed_once');
});
