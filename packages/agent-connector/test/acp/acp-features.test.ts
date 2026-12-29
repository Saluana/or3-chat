import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AcpAdapter } from '../../src/adapters/acp/acp-client.ts';
import { answerMessage, checkAnswers, describeForm } from '../../src/adapters/acp/elicitation.ts';
import { ReasoningStream } from '../../src/adapters/acp/reasoning.ts';
import { createRedactor } from '../../src/adapters/acp/redact.ts';
import type { AdapterEvent } from '../../src/adapters/types.ts';
import { confirmPickedDirectory, evaluateWorkingDirectory, createWorkingDirectoryPolicy } from '../../src/catalog/working-directory.ts';
import { showFolderDialog } from '../../src/runtime/folder-dialog.ts';
import { installMock } from './fixtures/install-mock.ts';

let root: string;
let home: string;
let bin: string;
let logFile: string;
const adapters: AcpAdapter[] = [];

beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'or3-acp-')));
    [home, bin, logFile] = [path.join(root, 'home'), path.join(root, 'bin'), path.join(root, 'agent.jsonl')];
    fs.mkdirSync(home);
    fs.mkdirSync(bin);
});
afterEach(async () => {
    await Promise.all(adapters.splice(0).map((adapter) => adapter.disconnect()));
    fs.rmSync(root, { recursive: true, force: true });
});

const agentLog = (): Array<Record<string, any>> =>
    fs.existsSync(logFile)
        // The last piece is empty, or a line the mock is still writing.
        ? fs.readFileSync(logFile, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line)) : [];
const received = (method: string) => agentLog().filter((entry) => entry.received === method).map((entry) => entry.params);
const folder = (name: string) => {
    fs.mkdirSync(path.join(home, name), { recursive: true });
    return confirmPickedDirectory(path.join(home, name), { homeDir: home });
};
const safe = () => createWorkingDirectoryPolicy(evaluateWorkingDirectory(undefined, undefined, { homeDir: home }));

function create(agentKey = 'codex', env: Record<string, string> = {}, options = {}) {
    const all = { MOCK_ACP_LOG: logFile, MOCK_ACP_STATE: path.join(root, 'sessions.json'), MOCK_ACP_FULL: '1', ...env };
    installMock(bin, all);
    const adapter = new AcpAdapter({
        agentKey, homeDir: home, pathOverride: bin, env: all, killGraceMs: 200, requestTimeoutMs: 5_000, ...options,
    });
    adapters.push(adapter);
    return adapter;
}
async function setup(agentKey = 'codex', env: Record<string, string> = {}, options = {}) {
    const adapter = create(agentKey, env, options);
    const capabilities = await adapter.connect({ hostName: 'Mac', workingDirectory: safe() });
    const { remoteSessionId } = await adapter.openSession({ threadId: 't1', workingDirectory: safe() });
    const events: AdapterEvent[] = [];
    const send = (text: string, requestId = 'r1') =>
        adapter.sendTurn({ threadId: 't1', remoteSessionId, requestId, text, onEvent: (event) => events.push(event) });
    return { adapter, capabilities, remoteSessionId, events, send };
}
const ofType = <T extends AdapterEvent['type']>(events: AdapterEvent[], type: T) =>
    events.filter((event): event is Extract<AdapterEvent, { type: T }> => event.type === type);
const reply = (events: AdapterEvent[]) => ofType(events, 'message.delta').map((e) => e.delta).join('');
async function until<T>(read: () => T | undefined): Promise<T> {
    for (let i = 0; i < 600; i++) {
        const value = read();
        if (value !== undefined) return value;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Timed out waiting.');
}

describe('folders', () => {
    it('refuses the disk, the home folder, its parents and OR3 data, by any name', () => {
        fs.mkdirSync(path.join(home, '.or3', 'agent-connector'), { recursive: true });
        fs.symlinkSync(home, path.join(root, 'alias'));
        for (const refused of ['/', root, home, path.join(root, 'alias'), path.join(home, '.or3'), path.join(home, '.or3', 'agent-connector')])
            assert.throws(() => confirmPickedDirectory(refused, { homeDir: home }), { code: 'folder_refused' }, refused);
        if (fs.existsSync('/System/Volumes/Data/Users'))
            assert.throws(() => confirmPickedDirectory('/System/Volumes/Data', { homeDir: os.homedir() }), { code: 'folder_refused' });
        fs.writeFileSync(path.join(home, 'file'), '');
        for (const bad of ['relative', path.join(home, 'missing'), path.join(home, 'file')])
            assert.throws(() => confirmPickedDirectory(bad, { homeDir: home }), { code: 'unconfirmed_working_directory' }, bad);
        assert.equal(folder('.or3/agent-workspace').isDefaultSafeDir, true);
    });

    it('opens each session in its folder and replaces an unused one when the folder changes', async () => {
        const { adapter, remoteSessionId } = await setup('codex', { MOCK_ACP_CONTROLS: '1' });
        await adapter.sessionModels(remoteSessionId, 'large');
        const project = folder('shop');
        const moved = await adapter.openSession({ threadId: 't1', workingDirectory: project });
        assert.notEqual(moved.remoteSessionId, remoteSessionId);
        assert.equal((await adapter.openSession({ threadId: 't1', workingDirectory: project })).remoteSessionId, moved.remoteSessionId);
        assert.deepEqual(received('session/new').map((p) => p.cwd), [safe().path, project.path]);
        assert.deepEqual(received('session/close').map((p) => p.sessionId), [remoteSessionId]);
        assert.equal((await adapter.sessionModels(moved.remoteSessionId)).currentModelId, 'large');
        assert.equal(received('session/set_config_option').length, 0, 'no permission mode was changed');
        await adapter.forkSession(moved.remoteSessionId, 't2');
        assert.equal(received('session/fork')[0].cwd, project.path);
    });

    it('checks the folder again on resume', async () => {
        const project = folder('shop');
        const { adapter } = await setup();
        const { remoteSessionId } = await adapter.openSession({ threadId: 't2', workingDirectory: project });
        await adapter.disconnect();
        await adapter.connect({ hostName: 'Mac', workingDirectory: safe() });
        fs.renameSync(project.path, project.path + '-old');
        const resume = () => adapter.openSession({ threadId: 't2', workingDirectory: project, resumeSessionId: remoteSessionId });
        await assert.rejects(resume(), { code: 'unconfirmed_working_directory' });
        fs.symlinkSync(project.path + '-old', project.path);
        await assert.rejects(resume(), /points somewhere else/);
        assert.equal(received('session/load').length, 0);
        fs.unlinkSync(project.path);
        fs.renameSync(project.path + '-old', project.path);
        assert.equal((await resume()).resumed, true);
        assert.equal(received('session/load')[0].cwd, project.path);
    });

    it('reads the dialog: picked, cancelled, broken, and stopped', async () => {
        const run = (script: string, signal = new AbortController().signal) =>
            showFolderDialog('/start', signal, { command: '/bin/sh', args: ['-c', script] });
        assert.equal(await run('echo "/Users/me/My Shop/"'), '/Users/me/My Shop/');
        assert.equal(await run('echo "execution error: User canceled. (-128)" >&2; exit 1'), undefined);
        await assert.rejects(run('echo "cannot open display" >&2; exit 1'), /folder_dialog_unavailable/);
        await assert.rejects(showFolderDialog('/', new AbortController().signal, { command: '/missing', args: [] }), /folder_dialog_unavailable/);
        const stop = new AbortController();
        setTimeout(() => stop.abort(), 30);
        assert.equal(await run('sleep 5', stop.signal), undefined);
    });
});

describe('questions', () => {
    const redact = createRedactor({ MY_TOKEN: 'hunter2-very-private' });
    const schema = (properties: Record<string, unknown>, required: string[] = [], message = 'Pick') =>
        ({ message, requestedSchema: { type: 'object', properties, required } });

    it('distinguishes an explicit empty-string choice from a missing answer', () => {
        const form = describeForm(schema({
            prefix: { type: 'string', oneOf: [{ const: '', title: 'No prefix' }, { const: 'dev-' }] },
        }, ['prefix']), redact);
        assert.ok(form && form !== 'secret');
        assert.equal(checkAnswers(form.fields, {}), undefined);
        assert.deepEqual(checkAnswers(form.fields, { prefix: '' }), { prefix: '' });
    });

    it('describes every field type the spec has and checks answers against its rules', () => {
        const form = describeForm(schema({
            name: { type: 'string', title: 'Name', minLength: 2, maxLength: 5, pattern: '^[a-z]+$' },
            mail: { type: 'string', format: 'email' },
            day: { type: 'string', format: 'date', default: '2026-01-31' },
            count: { type: 'integer', minimum: 1, maximum: 9, default: 3 },
            ratio: { type: 'number' },
            sure: { type: 'boolean', default: false },
            color: { type: 'string', enum: ['red', 'blue'] },
            size: { type: 'string', oneOf: [{ const: 's', title: 'Small', description: 'Fits all' }] },
            tags: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['a', 'b', 'c'] } },
        }, ['name']), redact);
        assert.ok(form && form !== 'secret');
        assert.deepEqual(form.fields.map((f) => f.type),
            ['text', 'text', 'text', 'integer', 'number', 'boolean', 'select', 'select', 'multiselect']);
        assert.deepEqual(form.fields.map((f) => f.default), [undefined, undefined, '2026-01-31', 3, undefined, false, undefined, undefined, undefined]);
        assert.equal(form.fields[7]!.options![0]!.description, 'Fits all');
        const ok = { name: 'abc', mail: 'a@b.co', day: '2026-02-28', count: 9, ratio: 0.5, sure: true, color: 'red', size: 's', tags: ['a', 'c'] };
        assert.deepEqual(checkAnswers(form.fields, ok), ok);
        assert.deepEqual(checkAnswers(form.fields, { name: 'abc', mail: '', tags: [] }), { name: 'abc' }, 'optional ones can be left out');
        for (const wrong of [
            {}, { name: 'a' }, { name: 'abcdef' }, { name: 'ABC' }, { name: 7 }, { mail: 'nope' }, { day: '2026-02-30' },
            { count: 1.5 }, { count: 10 }, { count: '3' }, { ratio: NaN }, { sure: 'yes' }, { color: 'green' }, { tags: ['a', 'a'] },
            { tags: ['a', 'b', 'c'] }, { tags: ['z'] }, { extra: 1 },
        ]) {
            const input = Object.keys(wrong).length ? { ...ok, ...wrong } : wrong;
            assert.equal(checkAnswers(form.fields, input), undefined, JSON.stringify(wrong));
        }
        assert.equal(checkAnswers(form.fields, null), undefined);
    });

    it('checks the calendar day of a date-time answer before applying its offset', () => {
        const form = describeForm(schema({ when: { type: 'string', format: 'date-time' } }), redact);
        assert.ok(form && form !== 'secret');
        const leapDay = { when: '2024-02-29T23:30:00-08:00' };
        assert.deepEqual(checkAnswers(form.fields, leapDay), leapDay);
        assert.equal(checkAnswers(form.fields, { when: '2025-02-29T23:30:00-08:00' }), undefined);
    });

    it('limits the time an agent\'s pattern may take', () => {
        const form = describeForm(schema({ x: { type: 'string', pattern: '^(a+)+$' } }), redact);
        assert.ok(form && form !== 'secret');
        const started = Date.now();
        assert.equal(checkAnswers(form.fields, { x: 'a'.repeat(40) + '!' }), undefined);
        assert.ok(Date.now() - started < 2_000);
        assert.equal(describeForm(schema({ x: { type: 'string', pattern: '(' } }), redact), undefined);
    });

    it('never shows a form that asks for a secret, or one it cannot show', () => {
        const text = { type: 'string' };
        for (const secret of [
            schema({ api_key: text }), schema({ apiKey: text }), schema({ q: { ...text, title: 'What is your password?' } }),
            schema({ q: { ...text, _meta: { codex: { isSecret: true } } } }), schema({ q: { ...text, format: 'password' } }),
            schema({ answer: text }, [], 'Please paste your GitHub token here.'), schema({ pin: { type: 'integer' } }),
        ]) assert.equal(describeForm(secret, redact), 'secret', JSON.stringify(secret));
        for (const fine of [
            schema({ answer: text }, [], 'Should the token be kept in a file?'),
            schema({ answer: { ...text, enum: ['password login', 'passkey'] } }, [], 'Which sign-in method should the app use?'),
        ]) assert.notEqual(describeForm(fine, redact), 'secret');
        for (const odd of [
            null, {}, schema({}), schema({ a: { type: 'object' } }), schema({ a: { type: 'array', items: { type: 'number' } } }),
            schema({ a: { ...text, enum: [] } }), schema({ a: { ...text, enum: ['x', 'x'] } }), schema({ a: text }, ['b']),
            schema({ a: { ...text, enum: ['hunter2-very-private'] } }),
            schema(Object.fromEntries(Array.from({ length: 21 }, (_, i) => ['f' + i, text]))),
        ]) assert.equal(describeForm(odd, redact), undefined, JSON.stringify(odd));
        const leaky = describeForm(schema({ a: text }, [], 'Use hunter2-very-private?‮'), redact);
        assert.ok(leaky && leaky !== 'secret');
        assert.equal(leaky.message, 'Use [redacted]?\\u202e');
    });

    const ask = '[elicit]' + JSON.stringify({ requestedSchema: { type: 'object', properties: { q: { type: 'string', title: 'Which one?' } }, required: ['q'] } });

    it('sends answers, and keeps the card open when they are wrong', async () => {
        const { adapter, events, send } = await setup();
        const running = send(ask);
        const card = await until(() => ofType(events, 'question.prompt')[0]);
        assert.equal(card.form![0]!.label, 'Which one?');
        const answer = (answers: Record<string, string>) =>
            adapter.resolvePermission({ approvalId: card.approvalId, decision: 'answer', selectedOptionId: 'submit', answers });
        assert.equal(await answer({}), false);
        assert.equal(await adapter.resolvePermission({ approvalId: card.approvalId, decision: 'allow_once' }), false);
        assert.equal(await answer({ q: 'the blue one' }), true);
        assert.equal((await running).completed, true);
        assert.deepEqual(agentLog().find((e) => e.elicited)!.elicited, { action: 'accept', content: { q: 'the blue one' } });
        assert.equal(ofType(events, 'approval.request').length, 0);
    });

    it('declines, expires, is withdrawn, and ends with the turn', async () => {
        const { adapter, events, send, remoteSessionId } = await setup('codex', {}, { questionTimeoutMs: 300 });
        const outcome = async (id: string, text: string, act: (approvalId: string) => unknown) => {
            const seen = ofType(events, 'question.prompt').length;
            const running = send(text, id);
            await act((await until(() => ofType(events, 'question.prompt')[seen])).approvalId);
            await running;
            return [ofType(events, 'approval.resolved').at(-1)!.outcome, agentLog().findLast((e) => e.elicited)!.elicited.action];
        };
        assert.deepEqual(await outcome('a', ask, (approvalId) => adapter.resolvePermission({ approvalId, decision: 'deny' })), ['deny', 'decline']);
        assert.deepEqual(await outcome('b', ask, () => {}), ['expired', 'cancel']);
        const withdrawn = ask.replace('{', '{"cancelAfter":30,');
        assert.deepEqual(await outcome('c', withdrawn, () => {}), ['cancelled', 'cancel']);
        assert.deepEqual(await outcome('d', ask, () => adapter.cancelTurn({ remoteSessionId, requestId: 'd' })), ['cancelled', 'cancel']);
    });

    // What Codex 0.1xx sends for a question with choices and an "other" answer.
    const choice = (required: boolean) => ({
        type: 'object',
        properties: {
            color: {
                type: 'string', title: 'Which color?', _meta: { codex: { isOther: true, isSecret: false } },
                oneOf: [
                    { const: 'Blue', title: 'Blue' }, { const: 'Red', title: 'Red' },
                    { const: 'None of the above', title: 'None of the above', description: 'Provide a different answer in the note field.' },
                ],
            },
            color_note: {
                type: 'string', title: 'Additional answer or note',
                _meta: { codex: { questionId: 'color', role: 'user_note', isSecret: false } },
            },
        },
        ...(required ? { required: ['color'] } : {}),
    });

    it('links a Codex note even when it precedes its required question in the schema', () => {
        const { color, color_note } = choice(true).properties;
        const form = describeForm(schema({ color_note, color }, ['color']), redact);
        assert.ok(form && form !== 'secret');
        const answers = { color_note: 'Teal' };
        assert.deepEqual(checkAnswers(form.fields, answers), answers);
        assert.equal(form.others.get('color'), 'None of the above');
        assert.equal(answerMessage(form.fields, answers), '> Which color?\n\nTeal');
    });

    it('takes an answer in the owner\'s own words instead of a choice', async () => {
        const { adapter, events, send } = await setup();
        const running = send('[elicit]' + JSON.stringify({ requestedSchema: choice(true) }));
        const card = await until(() => ofType(events, 'question.prompt')[0]);
        assert.deepEqual(card.form![0]!.options!.map((o) => o.value), ['Blue', 'Red'], 'the note replaces the catch-all choice');
        assert.equal(card.form![1]!.noteFor, 'color');
        assert.equal(card.detached, undefined);
        const answer = (answers: Record<string, string>) =>
            adapter.resolvePermission({ approvalId: card.approvalId, decision: 'answer', selectedOptionId: 'submit', answers });
        assert.equal(await answer({ color_note: '  ' }), false);
        assert.equal(await answer({ color_note: 'Teal' }), true);
        await running;
        assert.deepEqual(agentLog().find((e) => e.elicited)!.elicited,
            { action: 'accept', content: { color_note: 'Teal', color: 'None of the above' } });
        assert.equal(answerMessage(card.form!, { color: 'Blue', color_note: 'a dark one' }), '> Which color?\n\nBlue\n\na dark one');
        assert.equal(answerMessage(card.form!, {}), '');
    });

    it('keeps a question the agent did not wait for, and never answers it on the owner\'s behalf', async () => {
        const { events, send } = await setup();
        await send('[elicit]' + JSON.stringify({ message: 'Which color?', requestedSchema: choice(false), _meta: { codex: { delivery: 'async' } } }));
        const card = ofType(events, 'question.prompt')[0]!;
        assert.equal(card.detached, true);
        assert.ok(card.expiresAt - Date.now() > 24 * 60 * 60_000);
        assert.equal(ofType(events, 'approval.resolved').length, 0, 'the end of the reply does not withdraw it');
        // Codex passes a cancel on as "The user cancelled the question form".
        assert.deepEqual((await until(() => agentLog().find((e) => e.elicited)))!.elicited, { refused: -32800 });
    });

    it('declines a secret or unshowable form at once, and refuses link mode', async () => {
        const { events, send } = await setup();
        const secret = '[elicit]' + JSON.stringify({ requestedSchema: { type: 'object', properties: { password: { type: 'string' } } } });
        await send(secret);
        assert.match(ofType(events, 'progress.update')[0]!.label, /asked for a password/);
        await send('[elicit]' + JSON.stringify({ mode: 'url', url: 'https://example.com', elicitationId: 'x' }), 'r2');
        assert.equal(ofType(events, 'question.prompt').length, 0);
        assert.equal(reply(events), 'form cancelform refused -32602');
    });
});

describe('thinking', () => {
    it('counts thought separators toward the limit and only reports actual truncation', () => {
        const out: string[] = [];
        const stream = new ReasoningStream(text => text, delta => out.push(delta));
        for (let i = 0; i < 64; i++) stream.push('x'.repeat(998), String(i));
        stream.push('ok');
        stream.flush();
        assert.equal(out.join('').length, 64_000);
        assert.ok(out.join('').endsWith('ok'));
        stream.push('more');
        stream.flush();
        assert.equal(out.join('').slice(64_000), '\n\n[The rest of the thinking is not shown.]');
    });

    it('never lets a secret through, however it is split', () => {
        const secret = 'hunter2-very-private';
        const text = `First I look at the file. password: ${secret}abc then Bearer abcdefgh12345678 and go on with more words after it, ` +
            '日本語のかんがえは空白なしでながく続くことがあります。'.repeat(8) + ' end';
        const redact = createRedactor({ MY_SECRET: secret });
        for (const size of [1, 3, 7, 50, 1_000]) {
            const out: string[] = [];
            const stream = new ReasoningStream(redact, (delta) => out.push(delta));
            for (let i = 0; i < text.length; i += size) stream.push(text.slice(i, i + size));
            assert.ok(out.length > 0, 'streams before the end');
            stream.flush();
            assert.equal(out.join(''), redact(text));
        }
    });

    it('starts a paragraph per thought and stops at the limit', () => {
        const out: string[] = [];
        const stream = new ReasoningStream((text) => text, (delta) => out.push(delta));
        stream.push('One.', 'a');
        stream.push('Two.', 'b');
        stream.flush();
        stream.push('Three.', 'b');
        for (let i = 0; i < 10; i++) stream.push('word '.repeat(2_000), 'b');
        stream.flush();
        const text = out.join('');
        assert.match(text, /^One\.\n\nTwo\.\n\nThree\.word/);
        assert.ok(text.length < 64_100);
        assert.equal(text.match(/is not shown/g)!.length, 1);
    });

    it('streams thinking before the reply and keeps the light indicator without text', async () => {
        const { events, send } = await setup('hermes');
        await send('[think]' + JSON.stringify([{ text: '' }, { text: 'Look first. ' }, { text: 'Then act.' }, { reply: 'Done' }]));
        assert.equal(ofType(events, 'reasoning.delta').map((e) => e.delta).join(''), 'Look first. Then act.');
        assert.equal(ofType(events, 'progress.update').filter((e) => e.active).length, 1);
        assert.ok(events.findIndex((e) => e.type === 'reasoning.delta') < events.findIndex((e) => e.type === 'message.delta'));
        assert.ok(!events.slice(0, events.findIndex((e) => e.type === 'message.delta')).some((e) => e.type === 'turn.state'));
        assert.equal(reply(events), 'Done');
    });
});

describe('steering', () => {
    it('is off unless the reviewed agent advertises it', async () => {
        const hermes = await setup('hermes');
        assert.equal(hermes.capabilities.steering, false);
        await assert.rejects(hermes.adapter.steerTurn({ remoteSessionId: hermes.remoteSessionId, requestId: 'r1', text: 'x' }),
            { code: 'unsupported_capability' });
        assert.equal((await setup('codex', { MOCK_ACP_FULL: '' })).capabilities.steering, false);
    });

    it('joins the running turn, and nothing else', async () => {
        const { adapter, capabilities, remoteSessionId, events, send } = await setup();
        assert.equal(capabilities.steering, true);
        const running = send('[steerable]');
        await until(() => (reply(events) ? true : undefined));
        const steer = (text: string, requestId = 'r1') => adapter.steerTurn({ remoteSessionId, requestId, text });
        await assert.rejects(steer('refuse this'));
        await assert.rejects(steer('/permissions full'), { code: 'unsupported_capability' });
        assert.equal(await steer('and tests'), 'sent');
        await running;
        assert.equal(await steer('too late'), 'not_running');
        assert.equal(await steer('elsewhere', 'unknown'), 'not_running');
        assert.equal(reply(events), 'working steered and tests');
        const params = received('_session/steering').at(-1);
        assert.deepEqual(params, {
            sessionId: remoteSessionId, prompt: [{ type: 'text', text: 'and tests' }],
            _meta: { steering: { idleBehavior: 'promptRequired' } },
        });
        assert.equal(received('_session/steering').length, 2);
    });

    it('reports an unconfirmed delivery when the agent disappears', async () => {
        const { adapter, remoteSessionId, events, send } = await setup();
        const running = send('[steerable]');
        await until(() => (reply(events) ? true : undefined));
        assert.equal(await adapter.steerTurn({ remoteSessionId, requestId: 'r1', text: 'lost' }), 'unconfirmed');
        assert.equal((await running).uncertain, true);
    });
});

describe('titles, closing and deleting', () => {
    it('uses only what the agent advertised', async () => {
        const { adapter, remoteSessionId } = await setup('hermes', { MOCK_ACP_FULL: '' });
        await adapter.renameSession(remoteSessionId, 'Mine');
        await assert.rejects(adapter.deleteSession(remoteSessionId), { code: 'unsupported_capability' });
        await adapter.closeSession(remoteSessionId);
        assert.deepEqual([received('session/set_title'), received('session/close'), received('session/delete')], [[], [], []]);
    });

    it('stops a running turn, closes, and treats an already missing copy as deleted', async () => {
        const { adapter, capabilities, remoteSessionId, send } = await setup();
        assert.equal(capabilities.sessionDelete, true);
        await adapter.renameSession(remoteSessionId, 'Mine');
        assert.deepEqual(received('session/set_title'), [{ sessionId: remoteSessionId, title: 'Mine' }]);
        const running = send('[slow]');
        await until(() => (received('session/prompt').length ? true : undefined));
        await adapter.closeSession(remoteSessionId);
        assert.equal((await running).completed, false);
        await adapter.deleteSession(remoteSessionId);
        await adapter.deleteSession('unknown-session');
    });

    it('says so when the agent does not stop', async () => {
        const { adapter, remoteSessionId, events, send } = await setup('hermes', {}, { cancelConfirmTimeoutMs: 50 });
        const running = send('[stubborn]');
        await until(() => (reply(events) ? true : undefined));
        await assert.rejects(adapter.closeSession(remoteSessionId), { code: 'agent_still_running' });
        await running;
    });
});

describe('sign-in', () => {
    const config = () => ({ hostName: 'Mac', workingDirectory: safe(), profileId: 'default' });
    const methods = JSON.stringify([{ id: 'api-key', name: 'API key' }, { id: 'chat-gpt', name: 'ChatGPT' }]);

    it('uses only the reviewed method and reads only the state', async () => {
        const adapter = create('codex', { MOCK_ACP_AUTH_METHODS: methods });
        await adapter.signIn(config(), new AbortController().signal);
        assert.deepEqual(received('authenticate'), [{ methodId: 'chat-gpt' }]);
        assert.equal(received('auth/status').length, 1);
    });

    it('fails plainly when the method is missing, needs a key or a terminal, or does not finish', async () => {
        for (const [agent, offered] of [
            ['codex', '[{"id":"api-key"}]'], ['codex', '[{"id":"chat-gpt","type":"env_var"}]'], ['hermes', '[{"id":"chat-gpt"}]'],
        ] as const)
            await assert.rejects(create(agent, { MOCK_ACP_AUTH_METHODS: offered }).signIn(config(), new AbortController().signal),
                { code: 'sign_in_unavailable' });
        assert.equal(received('authenticate').length, 0);
        for (const env of [{ MOCK_ACP_SIGN_IN: 'fail' }, { MOCK_ACP_AUTH_STATE: 'unauthenticated' }] as Record<string, string>[])
            await assert.rejects(create('codex', { MOCK_ACP_AUTH_METHODS: methods, ...env }).signIn(config(), new AbortController().signal),
                { code: 'sign_in_failed', message: 'Sign-in did not finish.' });
    });

    it('tells the agent when the owner cancels', async () => {
        const adapter = create('codex', { MOCK_ACP_AUTH_METHODS: methods, MOCK_ACP_SIGN_IN: 'hang' });
        const cancel = new AbortController();
        const signingIn = adapter.signIn(config(), cancel.signal);
        const failed = assert.rejects(signingIn, { code: 'sign_in_failed' });
        await until(() => (received('authenticate').length ? true : undefined));
        cancel.abort();
        await failed;
        await until(() => (received('$/cancel_request').length ? true : undefined));
        await adapter.disconnect();
        assert.equal(adapter.childPid === undefined || !fs.existsSync(`/proc/${adapter.childPid}`), true);
    });
});
