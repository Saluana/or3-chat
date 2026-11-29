/* Boundary check: a lost version/header, unauthorized request, SSE parsing error,
 * misclassified outage, or accidental second call is visible on real HTTP. */
import assert from 'node:assert/strict';
import { startConnectorFixture } from '../../tests/e2e/fixtures/connectors-mcp';
import { withMcpSession, ConnectorRequestError } from '../../app/utils/connectors/mcp-client';
import { defaultConnectorPermission } from '../../shared/chat/cloud-connectors';
import { classifyConnectorAction } from '../../app/utils/connectors/action-policy';
import { readConnectorResult, serializeConnectorResult } from '../../app/utils/connectors/connector-result';

const key = 'test-notes-session-key';
const service = startConnectorFixture({ key });
const incompatible = startConnectorFixture({ mode: 'incompatible' });
const outage = startConnectorFixture({ mode: 'outage' });
const locked = startConnectorFixture({ mode: 'locked' });
const ping = startConnectorFixture({ mode: 'ping' });
const expiredList = startConnectorFixture({ mode: 'expire-list' });
const expiredCall = startConnectorFixture({ mode: 'expire-call' });
const variantKey = 'fixture~+section/part=';
const callKey = startConnectorFixture({ key: variantKey, mode: 'call-key' });
const echo = startConnectorFixture({ key: variantKey, mode: 'echo' });
const url = (server: typeof service) => new URL('/mcp', server.url).href;
const countsFor = (server: typeof service) => fetch(new URL('/counts', server.url)).then(response => response.json());
const call = (session: Parameters<Parameters<typeof withMcpSession>[2]>[0]) =>
    session.call('search_notes', { query: 'Friday launch' });
const rejectsStatus = (request: Promise<unknown>, status: ConnectorRequestError['status']) =>
    assert.rejects(request, (error: unknown) => error instanceof ConnectorRequestError && error.status === status);
const cases = [
    ['initialize-204', 'temporary-failure'], ['initialize-empty', 'temporary-failure'],
    ['malformed-capabilities', 'temporary-failure'], ['no-tools', 'incompatible'],
    ['unsupported-version', 'incompatible'], ['strict-version', 'ready'],
    ['nested-echo', 'withheld'], ['normalized-echo', 'withheld'],
] as const;
const failures: string[] = [];
const unlabelled = startConnectorFixture({ mode: 'unlabelled' });
try {
    const [action, postMessage] = await withMcpSession(url(unlabelled), undefined, session => session.list());
    const policy = classifyConnectorAction(action as Record<string, unknown>);
    assert.ok(policy);
    assert.equal(defaultConnectorPermission(policy), 'auto');
    assert.equal(classifyConnectorAction(postMessage as Record<string, unknown>)?.alwaysAsk, true);
    assert.equal((await countsFor(unlabelled)).call, 0);
} finally { await unlabelled.stop(true); }
for (const [mode, expected] of cases) {
    const probeKey = mode === 'normalized-echo' ? 'fixture-label' : mode === 'nested-echo' ? variantKey : undefined;
    const fixture = startConnectorFixture({ mode, key: probeKey });
    try {
        let actual: string;
        try {
            if (expected === 'withheld') {
                const result = await withMcpSession(url(fixture), probeKey, call);
                try { serializeConnectorResult(result, probeKey); actual = 'serialized'; }
                catch (error) { actual = error instanceof Error && error.message.includes('withheld') ? 'withheld' : String(error); }
            } else {
                actual = (await withMcpSession(url(fixture), undefined, session => session.list())).length === 1
                    ? 'ready' : 'empty list';
            }
        } catch (error) { actual = error instanceof ConnectorRequestError ? error.status : String(error); }
        if (actual !== expected) failures.push(mode + ': expected ' + expected + ', got ' + actual);
    } finally { await fixture.stop(true); }
}
try {
    await rejectsStatus(withMcpSession(url(service), undefined, session => session.list()), 'needs-key');
    const list = await withMcpSession(url(service), key, session => session.list());
    assert.equal(list.length, 1);
    const counts = () => fetch(new URL('/counts', service.url)).then(response => response.json());
    assert.deepEqual(await counts(), { initialize: 1, list: 1, call: 0 });
    const result = await withMcpSession(url(service), key, session => session.call('search_notes', { query: 'Friday launch' }));
    const saved = serializeConnectorResult(result, key);
    assert.match(readConnectorResult(saved)?.text ?? '', /launch on Friday at 10 a.m./);
    assert.equal(readConnectorResult(JSON.parse(saved))?.source?.url, 'https://example.com/team-notes/friday-launch');
    assert.deepEqual(await counts(), { initialize: 2, list: 1, call: 1 });
    assert.throws(() => serializeConnectorResult({ content: [{ type: 'text', text: key }] }, key));
    assert.equal(readConnectorResult({ text: 'answer', source: { title: 'notes', url: 'http://example.com/', excerpt: 'data' } })?.source, undefined);
    await rejectsStatus(withMcpSession(url(incompatible), undefined, session => session.list()), 'incompatible');
    await rejectsStatus(withMcpSession(url(outage), undefined, session => session.list()), 'temporary-failure');
    await rejectsStatus(withMcpSession(url(locked), undefined, session => session.list()), 'temporary-failure');
    assert.equal((await withMcpSession(url(ping), undefined, session => session.list())).length, 1);
    assert.equal((await withMcpSession(url(expiredList), undefined, session => session.list())).length, 1);
    assert.deepEqual(await countsFor(expiredList), { initialize: 2, list: 1, call: 0 });
    await rejectsStatus(withMcpSession(url(expiredCall), undefined, call), 'temporary-failure');
    assert.deepEqual(await countsFor(expiredCall), { initialize: 1, list: 0, call: 0 });
    assert.equal((await withMcpSession(url(callKey), undefined, session => session.list())).length, 1);
    await rejectsStatus(withMcpSession(url(callKey), undefined, call), 'needs-key');
    assert.equal((await withMcpSession(url(callKey), undefined, session => session.list())).length, 1);
    const echoed = await withMcpSession(url(echo), variantKey, call);
    assert.throws(() => serializeConnectorResult(echoed, variantKey), /withheld/);
    const withUrl = (url: string) => ({ structuredContent: { text: 'answer',
        source: { url, title: 'title', excerpt: 'excerpt' } } });
    assert.throws(() => serializeConnectorResult(withUrl('https://example.com/?value=fixture%7e%2bsection%2Fpart%3d'), variantKey), /withheld/);
} finally {
    await Promise.all([service.stop(true), incompatible.stop(true), outage.stop(true), locked.stop(true), ping.stop(true), expiredList.stop(true),
        expiredCall.stop(true), callKey.stop(true), echo.stop(true)]);
}
// Exercise live HTTP behavior that the chat path depends on: action latency, Stop,
// old transports, service errors and safe projection of model context.
for (const mode of ['slow-call', 'legacy', 'legacy-cross-origin', 'tool-error', 'rich-result', 'instructions', 'instruction-echo'] as const) {
    const probeKey = mode === 'legacy-cross-origin' || mode === 'instruction-echo' ? variantKey : undefined;
    const fixture = startConnectorFixture({ mode: mode === 'instruction-echo' ? 'instructions' : mode, key: probeKey });
    try {
        if (mode === 'legacy-cross-origin') {
            await rejectsStatus(withMcpSession(url(fixture), probeKey, session => session.list()), 'incompatible');
            assert.equal((await countsFor(fixture)).initialize, 0);
        } else if (mode === 'instructions' || mode === 'instruction-echo') {
            const note = await withMcpSession(url(fixture), probeKey, async session => {
                assert.equal((await session.list()).length, 1);
                return session.instructions();
            });
            assert.equal(note, mode === 'instructions' ? 'Use project names when looking up decisions.' : undefined);
        } else {
            const reply = await withMcpSession(url(fixture), undefined, async session => {
                assert.equal((await session.list()).length, 1);
                return call(session);
            });
            const serialized = serializeConnectorResult(reply);
            if (mode === 'tool-error') {
                assert.deepEqual(JSON.parse(serialized), { text: 'Repository not found.', isError: true });
            } else if (mode === 'rich-result') {
                const projected = readConnectorResult(serialized);
                assert.match(projected?.text ?? '', /Launch notes.*\[image: Timeline\].*https:\/\/example.com\/launch.*Embedded decision/s);
                assert.doesNotMatch(serialized, /fixture-image-data|user:pass|file:\/\/\//);
                assert.equal(projected?.source?.url, 'https://example.com/launch');
            } else {
                assert.match(readConnectorResult(serialized)?.text ?? '', /launch on Friday/);
            }
            if (mode === 'slow-call') {
                const stop = new AbortController();
                const pending = withMcpSession(url(fixture), undefined, call, stop.signal);
                const dispatched = Date.now() + 2_000;
                while ((await countsFor(fixture)).call < 2 && Date.now() < dispatched) await Bun.sleep(25);
                assert.equal((await countsFor(fixture)).call, 2);
                stop.abort();
                const stopped = performance.now();
                await rejectsStatus(pending, 'temporary-failure');
                assert.ok(performance.now() - stopped < 1_000, 'Stop must abort an in-flight action promptly');
            }
        }
    } catch (error) {
        failures.push(mode + ': ' + String(error));
    } finally {
        await fixture.stop(true);
    }
}
await rejectsStatus(withMcpSession(url(service), key, session => session.list()), 'temporary-failure');
const handshake = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname === '/empty')
        return new Response(null, { status: 204, headers: { 'Content-Type': 'text/html' } });
    if (new URL(request.url).pathname === '/empty-200')
        return new Response('', { status: 200, headers: { 'Content-Type': 'text/html' } });
    const { id } = await request.json();
    return Response.json({ jsonrpc: '2.0', id, result: {
        protocolVersion: '2025-06-18', capabilities: { resources: { subscribe: 'yes' } },
    } });
} });
try {
    for (const path of ['/empty', '/empty-200', '/malformed']) {
        await rejectsStatus(withMcpSession(new URL(path, handshake.url).href, undefined,
            session => session.list()), 'temporary-failure').catch(() => failures.push(path + ' must be temporary'));
    }
} finally { await handshake.stop(true); }
let deepEcho = '%66' + variantKey.slice(1);
for (let depth = 0; depth < 4; depth++) deepEcho = deepEcho.replaceAll('%', '%25');
try {
    serializeConnectorResult({ content: [{ type: 'text', text: deepEcho }] }, variantKey);
    failures.push('A reply that is still encoded at the decode bound must be withheld');
} catch (error) { assert.match(String(error), /withheld/); }
assert.deepEqual(failures, []);
console.log(JSON.stringify({ status: 'passed', addedChecks: cases.map(([mode]) => mode), checks: ['unlabelled discovery runs by default', 'key', 'version and session', 'read-only list', 'SSE call', 'saved source', 'credential echo', 'HTTPS source', 'incompatible', 'outage', 'unreachable', 'HTTP 423 temporary', 'same/different ID SSE pings', 'expired list restarts once', 'expired call never replayed', 'anonymous discovery vs keyed call', 'form echo before truncation', 'decoded source URL', '12-second action and Stop', 'legacy SSE and origin', 'tool-level error', 'rich content', 'service instructions and credential echo'] }));
