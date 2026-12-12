// Two independent Nitro processes share disposable SQLite stores and a loopback model.
// Run from a Basic Auth + SQLite production build. Only the spawned worker is terminated.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, open, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';

const dir = await mkdtemp(join(tmpdir(), 'or3-background-recovery-'));
const receiptPath = resolve(process.env.OR3_BACKGROUND_TEST_RECEIPT ?? join(dir, 'receipt.json'));
const entry = resolve('.output/server/index.mjs');
const fixture = 'fixture/model';
const capacityOnly = process.argv.includes('--capacity');
const text = 'Words the viewer saw.';
type ModelCall = { closed?: number };
const calls = new Map<string, ModelCall[]>();
const model = { id: fixture, name: 'Fixture', canonical_slug: fixture, context_length: 64000,
    architecture: { input_modalities: ['text'], output_modalities: ['text'], modality: 'text->text' },
    top_provider: { context_length: 64000, max_completion_tokens: 4096 }, supported_parameters: [],
    pricing: { prompt: '0', completion: '0' }, created: 0 };
const mock = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.endsWith('/models')) return Response.json({ data: [model] });
    if (path.endsWith('/endpoints')) return Response.json({ data: { ...model, endpoints: [model] } });
    if (path !== '/api/v1/chat/completions' || request.method !== 'POST') return Response.json({ data: [] });
    const body = await request.json();
    const key = JSON.stringify(body.messages).match(/qualification-(crash|stop|stall|complete|capacity|continue)/)?.[1];
    if (!key) return Response.json({ error: 'Unexpected fixture request' }, { status: 400 });
    const call: ModelCall = {};
    calls.set(key, [...(calls.get(key) ?? []), call]);
    let timer: ReturnType<typeof setInterval>;
    const closed = () => { call.closed ??= Date.now(); clearInterval(timer); };
    request.signal.addEventListener('abort', closed, { once: true });
    return new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { content: key === 'continue' ? '>> More words.' : text } }] }) + '\n\n'));
            if (key === 'complete' || key === 'continue') {
                controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
                controller.close();
            } else timer = setInterval(() => controller.enqueue(new TextEncoder().encode(': ping\n\n')), 250);
        },
        cancel: closed,
    }), { headers: { 'content-type': 'text/event-stream' } });
} });
const email = 'background-qualification@example.test', password = 'Fixture-' + crypto.randomUUID();
const environment = {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir, NODE_ENV: 'production', NODE_OPTIONS: '--max-old-space-size=1024',
    OR3_AUTH_PROVIDER: 'basic-auth', SSR_AUTH_ENABLED: 'true', AUTH_PROVIDER: 'basic-auth',
    NUXT_AUTH_REGISTRATION_MODE: capacityOnly ? 'open' : 'invite_only',
    OR3_AUTH_REGISTRATION_MODE: capacityOnly ? 'open' : 'invite_only', OR3_GUEST_ACCESS_ENABLED: 'false',
    OR3_BASIC_AUTH_DB_PATH: join(dir, 'auth.sqlite'), OR3_BASIC_AUTH_JWT_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    OR3_BASIC_AUTH_REFRESH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    NUXT_AUTH_BOOTSTRAP_EMAIL: email, OR3_BASIC_AUTH_BOOTSTRAP_EMAIL: email, OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD: password,
    OR3_CLOUD_SYNC_ENABLED: 'true', OR3_SYNC_ENABLED: 'true', OR3_SYNC_PROVIDER: 'sqlite',
    OR3_SQLITE_DRIVER: 'better-sqlite3', OR3_SQLITE_DB_PATH: join(dir, 'sync.sqlite'),
    OR3_STORAGE_FS_ROOT: join(dir, 'storage'), OR3_STORAGE_FS_TOKEN_SECRET: crypto.randomUUID(),
    OR3_BACKGROUND_STREAMING_ENABLED: 'true', OR3_BACKGROUND_STREAMING_PROVIDER: 'sqlite',
    OR3_BACKGROUND_ENCRYPTION_KEY: crypto.randomUUID() + crypto.randomUUID(), OR3_ADMIN_DATA_DIR: join(dir, 'admin'),
    NUXT_OPENROUTER_BASE_URL: mock.url.origin + '/api/v1', OR3_OPENROUTER_BASE_URL: mock.url.origin + '/api/v1',
    OPENROUTER_BASE_URL: mock.url.origin + '/api/v1', NUXT_OPENROUTER_API_KEY: 'fixture-only',
    OPENROUTER_API_KEY: 'fixture-only', OR3_OPENROUTER_API_KEY: 'fixture-only',
    NUXT_SECRETS_PROVIDER: '', NITRO_HOST: '127.0.0.1',
};
const servers: ReturnType<typeof Bun.spawn>[] = [];
async function waitFor<T>(read: () => T | Promise<T>, timeout = 10000): Promise<NonNullable<T>> {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const result = await read(); if (result) return result; await Bun.sleep(100); }
    throw new Error('Timed out waiting for ' + read.toString().slice(0, 100));
}
async function server(name: string) {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const origin = probe.url.origin, port = String(probe.port);
    await probe.stop(true);
    const log = await open(join(dir, name + '.log'), 'w');
    const process = Bun.spawn(['node', entry], { cwd: dir, env: { ...environment, NITRO_PORT: port, PORT: port },
        stdout: log.fd, stderr: log.fd });
    servers.push(process);
    await log.close();
    await waitFor(async () => {
        if (process.exitCode !== null) throw new Error(name + ' exited; see ' + dir);
        return (await fetch(origin + '/api/auth/session').catch(() => null))?.ok;
    }, 40000);
    return { process, origin };
}

let cookie = '', workspaceId = '';
async function api(origin: string, path: string, body?: unknown, sessionCookie = cookie, allowCapacity = false) {
    const response = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST',
        headers: { origin, cookie: sessionCookie, 'x-or3-cloud-intent': 'mutation', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    if (!response.ok && !(allowCapacity && response.status === 429)) throw new Error(path + ' HTTP ' + response.status + ' ' + (await response.text()).slice(0, 500));
    return response;
}
function turn(name: string, scope = workspaceId) {
    const id = crypto.randomUUID(), threadId = crypto.randomUUID(), messageId = crypto.randomUUID();
    const stamp = Math.floor(Date.now() / 1000);
    const row = { clock: 1, created_at: stamp, updated_at: stamp, deleted: false };
    return { model: fixture, messages: [{ role: 'user', content: 'qualification-' + name }],
        _background: true, _threadId: threadId, _messageId: messageId, _backgroundAdmissionId: id,
        _history: { version: 1, kind: 'new-turn', admissionId: id, generationId: crypto.randomUUID(), workspaceId: scope, threadId, messageId,
            thread: { ...row, id: threadId, title: name }, userMessage: { ...row, id: crypto.randomUUID(), thread_id: threadId,
                role: 'user', index: 0, data: { content: 'qualification-' + name } }, assistantMessage: { ...row, id: messageId,
                thread_id: threadId, role: 'assistant', index: 1, pending: true, data: {} as Record<string, unknown> } } };
}
async function start(origin: string, name: string) {
    const body = turn(name);
    body._history.assistantMessage.data = { content: '', generation_id: body._history.generationId, generation_state: 'streaming' };
    const { jobId } = await (await api(origin, '/api/openrouter/stream', body)).json();
    assert.equal(typeof jobId, 'string');
    return { body, jobId };
}
const results: Record<string, unknown> = {};
let db: Database | undefined;
try {
    const owner = await server('owner');
    const login = await api(owner.origin, '/api/basic-auth/sign-in', { email, password });
    cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    workspaceId = (await (await api(owner.origin, '/api/auth/session')).json()).session.workspace.id;
    const survivor = await server('survivor');
    db = new Database(environment.OR3_SQLITE_DB_PATH, { readwrite: true, create: false });
    const row = (id: string) => db!.query('SELECT status, content, history_phase, lease_expires_at FROM background_jobs WHERE id = ?')
        .get(id) as { status: string; content: string; history_phase: string; lease_expires_at: number } | null;
    if (capacityOnly) {
        const members = [{ cookie, scope: workspaceId }];
        for (let i = 1; i < 8; i++) {
            const registered = await api(owner.origin, '/api/basic-auth/register', {
                email: 'fixture-' + i + '@example.test', password, confirmPassword: password,
            }, '');
            const memberCookie = registered.headers.getSetCookie().map(v => v.split(';')[0]).join('; ');
            const session = (await (await api(owner.origin, '/api/auth/session', undefined, memberCookie)).json()).session;
            if (i < 5) {
                db.query('INSERT INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, ?, ?, ?)')
                    .run(crypto.randomUUID(), workspaceId, session.user.id, 'editor');
                await api(owner.origin, '/api/workspaces/active', { id: workspaceId }, memberCookie);
            }
            members.push({ cookie: memberCookie, scope: i < 5 ? workspaceId : session.workspace.id });
        }
        const submit = async (index: number, origin: string) => {
            const member = members[index]!;
            const body = turn('capacity', member.scope);
            body._history.assistantMessage.data = { content: '', generation_id: body._history.generationId, generation_state: 'streaming' };
            const response = await api(origin, '/api/openrouter/stream', body, member.cookie, true);
            const result = await response.json();
            if (response.status === 429) assert.equal(result.code, 'background_capacity_exceeded');
            else assert.equal(typeof result.jobId, 'string');
            return response.status;
        };
        // Paired requests race the two servers while keeping the fixture small.
        const busy: number[] = [];
        for (let i = 0; i < 20; i += 2) busy.push(...await Promise.all([
            submit(i % 5, owner.origin), submit((i + 1) % 5, survivor.origin),
        ]));
        const quiet = await Promise.all([submit(5, owner.origin), submit(6, survivor.origin), submit(7, owner.origin)]);
        assert.equal(busy.filter(s => s === 200).length, 10);
        assert.deepEqual(quiet, [200, 200, 200]);
        results.capacity = { busyAccepted: 10, busyRejected: 10, quietAccepted: 3, active: db.query(
            "SELECT count(*) AS n FROM background_jobs WHERE status = 'streaming'").get() };
    } else {
        if (process.argv.includes('--warm-survivor')) await Bun.sleep(72_000);
        const crash = await start(owner.origin, 'crash');
        const response = await api(owner.origin, '/api/jobs/' + crash.jobId + '/stream');
        const reader = response.body!.getReader(), decoder = new TextDecoder();
        let visible = '', pending = '';
        try {
            while (visible !== text) {
                const chunk = await reader.read();
                assert.equal(chunk.done, false, 'SSE closed before the expected prefix');
                pending += decoder.decode(chunk.value, { stream: true });
                const frames = pending.split('\n\n');
                pending = frames.pop()!;
                for (const frame of frames) {
                    const line = frame.split('\n').find(value => value.startsWith('data: '));
                    if (!line) continue;
                    const status = JSON.parse(line.slice(6)).status;
                    visible = status.content ?? visible + (status.content_delta ?? '');
                }
            }
        } finally { await reader.cancel(); }
        const expiry = row(crash.jobId)!.lease_expires_at;
        assert.equal(row(crash.jobId)!.content, visible);
        owner.process.kill('SIGKILL');
        await owner.process.exited;
        await waitFor(() => row(crash.jobId)?.history_phase === 'committed', 42000);
        const elapsed = Date.now() - expiry;
        assert.ok(elapsed >= 0 && elapsed <= 6000, 'lease recovery delay ' + elapsed);
        assert.equal(row(crash.jobId)!.content, visible);
        assert.equal(row(crash.jobId)!.status, 'error');
        assert.equal(calls.get('crash')?.length, 1);
        results.crash = { msAfterLeaseExpiry: elapsed, modelCalls: 1, observedVia: 'SSE', savedPrefixEqualsVisible: true,
            preCrashIdleMs: process.argv.includes('--warm-survivor') ? 72_000 : 0 };
        // Exercise the same admission envelope as the existing Continue action.
        const prior = crash.body._history;
        const saved = db.query<{ data_json: string; clock: number }, [string, string]>(
            'SELECT data_json, clock FROM s_messages WHERE workspace_id = ? AND id = ?').get(workspaceId, prior.messageId)!;
        const savedMessage = JSON.parse(saved.data_json);
        const admissionId = crypto.randomUUID(), generationId = crypto.randomUUID();
        const continued = await (await api(survivor.origin, '/api/openrouter/stream', {
            ...crash.body, messages: [{ role: 'assistant', content: visible }, { role: 'user', content: 'qualification-continue' }],
            _backgroundAdmissionId: admissionId,
            _history: { version: 1, kind: 'continuation', admissionId, generationId, workspaceId,
                threadId: prior.threadId, messageId: prior.messageId, expectedAssistant: { clock: saved.clock, generationId: prior.generationId },
                assistantMessage: { ...savedMessage, id: prior.messageId, clock: saved.clock + 1, pending: true, error: null,
                    data: { ...savedMessage.data, content: visible, generation_id: generationId, generation_state: 'streaming' } } },
        })).json();
        await waitFor(() => row(continued.jobId)?.history_phase === 'committed');
        assert.equal(row(continued.jobId)!.content.trim(), (visible + ' More words.').trim());
        assert.equal(calls.get('continue')?.length, 1);
        results.continuation = { modelCallsForExplicitContinue: 1, savedAnswer: row(continued.jobId)!.content };
        const alternate = await server('alternate');
        const stopped = await start(survivor.origin, 'stop');
        await waitFor(() => calls.get('stop')?.length);
        const beforeStop = Date.now();
        const stop = await (await api(alternate.origin, '/api/jobs/' + stopped.jobId + '/abort', {})).json();
        assert.equal(stop.state, 'cancel_requested');
        const close = await waitFor(() => calls.get('stop')?.[0]?.closed, 4000);
        await waitFor(() => row(stopped.jobId)?.status === 'aborted');
        assert.ok(close - beforeStop <= 2000);
        results.stop = { ack: stop.state, msToSocketClose: close - beforeStop };
        const completed = await start(survivor.origin, 'complete');
        await waitFor(() => row(completed.jobId)?.history_phase === 'committed');
        // Age only this disposable row. The running application's own retention sweep deletes it.
        db.query('UPDATE background_jobs SET completed_at = 1 WHERE id = ?').run(completed.jobId);
        const stallStart = Date.now();
        const stalled = await start(survivor.origin, 'stall');
        await waitFor(() => row(stalled.jobId)?.status === 'error', 55000);
        assert.equal(row(stalled.jobId)!.content, text);
        assert.equal(calls.get('stall')?.length, 1);
        results.stall = { msToClose: (await waitFor(() => calls.get('stall')?.[0]?.closed)) - stallStart, savedPartial: true };
        await waitFor(() => !row(completed.jobId), 85000);
        const replays = await Promise.all([alternate, survivor].map(async host =>
            (await api(host.origin, '/api/openrouter/stream', completed.body)).json()));
        assert.ok(replays.every(result => result.status === 'settled'));
        assert.equal(calls.get('complete')?.length, 1);
        const h = completed.body._history;
        const lookup = new URLSearchParams({ workspaceId, generationId: h.generationId, threadId: h.threadId, messageId: h.messageId });
        assert.equal((await (await api(alternate.origin, '/api/jobs/admission/' + h.admissionId + '?' + lookup)).json()).status, 'settled');
        // Represent subsequent synced edits and deletion in this disposable store.
        db.query("UPDATE s_messages SET clock = clock + 1, data_json = json_set(data_json, '$.data.content', 'Edited later') WHERE workspace_id = ? AND id = ?")
            .run(workspaceId, h.messageId);
        assert.equal((await (await api(alternate.origin, '/api/openrouter/stream', completed.body)).json()).status, 'settled');
        const message = () => db!.query<{ deleted: number; content: string }, [string, string]>(
            "SELECT deleted, json_extract(data_json, '$.data.content') AS content FROM s_messages WHERE workspace_id = ? AND id = ?").get(workspaceId, h.messageId);
        assert.equal(message()?.content, 'Edited later');
        db.query('UPDATE s_messages SET deleted = 1, clock = clock + 1 WHERE workspace_id = ? AND id = ?').run(workspaceId, h.messageId);
        assert.equal((await (await api(alternate.origin, '/api/openrouter/stream', completed.body)).json()).status, 'settled');
        assert.equal(message()?.deleted, 1);
        db.query('UPDATE s_threads SET deleted = 1, clock = clock + 1 WHERE workspace_id = ? AND id = ?').run(workspaceId, h.threadId);
        assert.equal((await (await api(alternate.origin, '/api/jobs/admission/' + h.admissionId + '?' + lookup)).json()).status, 'settled');
        assert.equal((await (await api(alternate.origin, '/api/openrouter/stream', completed.body)).json()).status, 'settled');
        assert.equal(calls.get('complete')?.length, 1);
        results.cleanupReplay = { simultaneousReplays: replays.length, status: 'settled', modelCalls: 1, lookup: 'settled',
            editedMessagePreserved: true, deletionPreserved: true, deletedThreadReplay: 'settled' };
    }
    await mkdir(resolve(receiptPath, '..'), { recursive: true });
    await writeFile(receiptPath, JSON.stringify(results, null, 2) + '\n');
    console.log(receiptPath, results);
} finally {
    db?.close();
    for (const process of servers) if (process.exitCode === null) process.kill('SIGTERM');
    for (const process of servers) {
        await Promise.race([process.exited, Bun.sleep(2500)]);
        if (process.exitCode === null) process.kill('SIGKILL');
        await process.exited;
    }
    await mock.stop(true);
    console.log('Fixture directory', dir);
}
