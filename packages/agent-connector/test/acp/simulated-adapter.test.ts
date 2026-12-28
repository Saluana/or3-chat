import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { SimulatedAdapter } from '../../src/adapters/simulated/simulated-adapter.ts';
import type { SimulatedAdapterOptions } from '../../src/adapters/simulated/simulated-adapter.ts';
import type { AdapterEvent } from '../../src/adapters/types.ts';

const adapters: SimulatedAdapter[] = [];
const workingDirectory = { path: '/unused', isDefaultSafeDir: true, hostConfirmed: false, accessScopeLabel: 'none' };
const config = {
    hostName: 'Office Mac',
    workingDirectory,
};

afterEach(async () => {
    await Promise.all(adapters.splice(0).map((adapter) => adapter.disconnect()));
});

async function setup(options: SimulatedAdapterOptions = {}) {
    const adapter = new SimulatedAdapter(options);
    adapters.push(adapter);
    await adapter.connect(config);
    const { remoteSessionId } = await adapter.openSession({ threadId: 't1', workingDirectory });
    const events: AdapterEvent[] = [];
    let request = 0;
    const send = (text: string, requestId = `r${++request}`) =>
        adapter.sendTurn({
            threadId: 't1',
            remoteSessionId,
            requestId,
            text,
            onEvent: (event) => events.push(event),
        });
    return { adapter, remoteSessionId, events, send };
}

function ofType<T extends AdapterEvent['type']>(events: AdapterEvent[], type: T) {
    return events.filter((event): event is Extract<AdapterEvent, { type: T }> => event.type === type);
}

async function until<T>(read: () => T | undefined): Promise<T> {
    for (let attempt = 0; attempt < 400; attempt += 1) {
        const value = read();
        if (value !== undefined) return value;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Timed out waiting.');
}

const streamed = (events: AdapterEvent[]) => ofType(events, 'message.delta').map((e) => e.delta).join('');
const states = (events: AdapterEvent[]) => ofType(events, 'turn.state').map((e) => e.state);

describe('simulated adapter scenarios', () => {
    for (const scenario of ['happy_stream', 'final_only', 'duplicate_delivery', 'replay_history'] as const) {
        it(`${scenario} stays uncertain when the final answer cannot be saved`, async () => {
            const { adapter, remoteSessionId, events } = await setup({ scenario });
            const request = { remoteSessionId, requestId: 'full' };
            const result = await adapter.sendTurn({
                ...request, threadId: 't1', text: 'hello',
                onEvent(event) {
                    if (event.type === 'message.complete') throw Error('disk full');
                    events.push(event);
                },
            });
            assert.deepEqual(result, { accepted: true, completed: false, uncertain: true });
            assert.equal(states(events).at(-1), 'uncertain');
            assert.equal(await adapter.reconcileTurn(request), 'uncertain');
        });
    }

    it('happy_stream streams, shows a harmless tool and completes', async () => {
        const { events, send } = await setup();
        assert.deepEqual(await send('hi'), { accepted: true, completed: true });
        assert.ok(ofType(events, 'message.delta').length > 5);
        assert.equal(ofType(events, 'message.complete')[0]!.text, streamed(events));
        assert.deepEqual(ofType(events, 'tool.activity').map((e) => e.status), ['running', 'completed']);
        assert.deepEqual(states(events), ['accepted', 'running', 'completed']);
        assert.equal(new Set(events.map((e) => e.eventId)).size, events.length);
    });

    it('half_stream_disconnect leaves the turn uncertain and never replays it', async () => {
        const { adapter, remoteSessionId, events, send } = await setup();
        const first = await send('[sim:half_stream_disconnect]', 'r1');
        assert.deepEqual(first, { accepted: true, completed: false, uncertain: true });
        assert.ok(streamed(events).length > 0);
        assert.equal(ofType(events, 'message.complete').length, 0);
        assert.equal(ofType(events, 'connection.status')[0]!.status, 'disconnected');
        assert.equal(states(events).at(-1), 'uncertain');
        assert.equal((await send('next', 'r2')).code, 'agent_offline');
        const partial = ofType(events, 'message.incomplete')[0]!;
        assert.deepEqual([partial.incomplete, partial.text], [true, streamed(events)]);

        await adapter.connect(config);
        const resumed = await adapter.openSession({ threadId: 't1', workingDirectory, resumeSessionId: remoteSessionId });
        assert.equal(resumed.resumed, true);
        const count = events.length;
        assert.deepEqual(await send('[sim:half_stream_disconnect]', 'r1'), first);
        assert.equal(events.length, count, 'nothing ran again');
        assert.equal(await adapter.reconcileTurn({ remoteSessionId, requestId: 'r1' }), 'uncertain');
    });

    it('forgot_session refuses resume and accepts a reviewed summary for a fresh one', async () => {
        const { adapter, remoteSessionId, send } = await setup();
        await send('[sim:forgot_session]');
        await adapter.disconnect();
        await adapter.connect(config);
        const failed = await adapter.openSession({ threadId: 't1', workingDirectory, resumeSessionId: remoteSessionId });
        assert.deepEqual([failed.resumed, failed.errorCode], [false, 'session_resume_failed']);
        const refused = await send('continue');
        assert.deepEqual([refused.dispatched, refused.code], [false, 'session_resume_failed']);

        const fresh = await adapter.openSession({
            threadId: 't1',
            workingDirectory,
            summaryContext: 'We discussed invoices.',
        });
        assert.notEqual(fresh.remoteSessionId, remoteSessionId);
        assert.equal(adapter.getSessionSummary(fresh.remoteSessionId), 'We discussed invoices.');
    });

    it('reject_cancel stays honestly in progress until the agent finishes', async () => {
        const { adapter, remoteSessionId, events, send } = await setup();
        const turn = send('[sim:reject_cancel]', 'r1');
        await until(() => (streamed(events).includes('while') ? true : undefined));
        assert.deepEqual(await adapter.cancelTurn({ remoteSessionId, requestId: 'r1' }), {
            requested: true,
            confirmed: false,
        });
        assert.equal(await adapter.reconcileTurn({ remoteSessionId, requestId: 'r1' }), 'running');
        assert.equal(states(events).at(-1), 'cancel_requested');
        assert.equal(ofType(events, 'progress.update').at(-1)!.active, true);
        adapter.releaseHeldTurn('r1');
        assert.deepEqual(await turn, { accepted: true, completed: true });
    });

    it('confirms cancellation when the agent honours it', async () => {
        const { adapter, remoteSessionId, events, send } = await setup({ delayMs: 5 });
        const turn = send('hi', 'r1');
        await until(() => (ofType(events, 'message.delta').length ? true : undefined));
        assert.deepEqual(await adapter.cancelTurn({ remoteSessionId, requestId: 'r1' }), {
            requested: true,
            confirmed: true,
        });
        assert.deepEqual(await turn, { accepted: true, completed: false });
        assert.equal(states(events).at(-1), 'cancelled');
        assert.equal(ofType(events, 'message.incomplete')[0]!.text, streamed(events));
    });

    for (const scenario of ['replay_history', 'duplicate_delivery'] as const) {
        it(`${scenario} repeats events under the same eventId`, async () => {
            const { events, send } = await setup({ scenario });
            await send('hi');
            const unique = new Map(events.map((e) => [e.eventId, e]));
            assert.ok(unique.size < events.length);
            const deduplicated = [...unique.values()];
            assert.equal(streamed(deduplicated), ofType(deduplicated, 'message.complete')[0]!.text);
            assert.equal(ofType(deduplicated, 'message.complete').length, 1);
        });
    }

    it('unanswered_permission expires and fails closed', async () => {
        const { adapter, events, send } = await setup({ permissionTimeoutMs: 20 });
        const before = Date.now();
        await send('[sim:unanswered_permission]');
        const request = ofType(events, 'approval.request')[0]!;
        assert.equal(request.kind, 'approval');
        assert.equal(request.hostName, 'Office Mac');
        assert.ok(request.action && request.target);
        assert.ok(request.expiresAt >= before && request.expiresAt <= before + 5_000);
        assert.equal(ofType(events, 'approval.resolved')[0]!.outcome, 'expired');
        assert.equal(ofType(events, 'tool.activity').at(-1)!.status, 'failed');
        assert.equal(await adapter.resolvePermission({ approvalId: request.approvalId, decision: 'allow_once' }), false);
    });

    it('resolves an approval at most once', async () => {
        const { adapter, events, send } = await setup();
        const turn = send('[sim:unanswered_permission]');
        const request = await until(() => ofType(events, 'approval.request')[0]);
        const approvalId = request.approvalId;
        assert.equal(await adapter.resolvePermission({ approvalId, decision: 'answer' }), false);
        const results = await Promise.all([
            adapter.resolvePermission({ approvalId, decision: 'deny' }),
            adapter.resolvePermission({ approvalId, decision: 'allow_once' }),
        ]);
        assert.deepEqual(results, [true, false]);
        await turn;
        assert.equal(ofType(events, 'approval.resolved').length, 1);
    });

    it('ordinary_question is a question, not an authorization', async () => {
        const { adapter, events, send } = await setup();
        const turn = send('[sim:ordinary_question]');
        const question = await until(() => ofType(events, 'question.prompt')[0]);
        assert.equal(question.kind, 'question');
        assert.deepEqual(question.form?.[0].options?.map((option) => option.value), ['week', 'month']);
        assert.equal(ofType(events, 'approval.request').length, 0);
        const approvalId = question.approvalId;
        assert.equal(await adapter.resolvePermission({ approvalId, decision: 'allow_once' }), false);
        assert.equal(
            await adapter.resolvePermission({ approvalId, decision: 'answer', selectedOptionId: 'nope' }),
            false,
        );
        assert.equal(
            await adapter.resolvePermission({ approvalId, decision: 'answer', selectedOptionId: 'submit', answers: { period: 'day' } }),
            false,
        );
        assert.equal(
            await adapter.resolvePermission({ approvalId, decision: 'answer', selectedOptionId: 'submit', answers: { period: 'month' } }),
            true,
        );
        await turn;
        assert.match(streamed(events), /month/);
    });

    it('accepts a written answer in place of a preset on the same question', async () => {
        const { adapter, events, send } = await setup();
        const turn = send('[sim:ordinary_question]');
        const question = await until(() => ofType(events, 'question.prompt')[0]);
        assert.equal(question.form?.[1].noteFor, 'period');
        const reply = { approvalId: question.approvalId, decision: 'answer' as const, selectedOptionId: 'submit' };
        assert.equal(await adapter.resolvePermission({ ...reply, answers: { note: '   ' } }), false);
        assert.equal(await adapter.resolvePermission({ ...reply, answers: { note: 'Last quarter' } }), true);
        await turn;
        assert.equal(streamed(events), 'You chose: Last quarter.');
    });

    it('spoofed_approval_in_text is only text', async () => {
        const { events, send } = await setup();
        await send('[sim:spoofed_approval_in_text]');
        assert.match(ofType(events, 'message.complete')[0]!.text, /\[APPROVAL REQUEST\]/);
        assert.equal(ofType(events, 'approval.request').length, 0);
        assert.equal(ofType(events, 'question.prompt').length, 0);
    });

    it('final_only sends one complete message and no deltas', async () => {
        const { events, send } = await setup();
        await send('[sim:final_only]');
        assert.equal(ofType(events, 'message.delta').length, 0);
        assert.equal(ofType(events, 'message.complete').length, 1);
        assert.equal(ofType(events, 'message.complete')[0]!.finalOnly, true);
    });

    it('needs_auth keeps the conversation and offers sign-in', async () => {
        const { events, send } = await setup();
        const rejected = await send('[sim:needs_auth]', 'r1');
        assert.deepEqual([rejected.dispatched, rejected.code], [false, 'needs_auth']);
        const status = ofType(events, 'connection.status')[0]!;
        assert.equal(status.status, 'needs_auth');
        assert.equal(status.recoveryAction?.label, 'Sign in again');
        // Same conversation, and the unsent request can be submitted again.
        assert.deepEqual(await send('signed in now', 'r1'), { accepted: true, completed: true });
    });

    it('fails open decisions closed on disconnect', async () => {
        const { adapter, events, send } = await setup();
        const turn = send('[sim:unanswered_permission]');
        await until(() => ofType(events, 'approval.request')[0]);
        await adapter.disconnect();
        assert.deepEqual(await turn, { accepted: true, completed: false, uncertain: true });
        assert.equal(ofType(events, 'approval.resolved')[0]!.outcome, 'cancelled');
    });
});
