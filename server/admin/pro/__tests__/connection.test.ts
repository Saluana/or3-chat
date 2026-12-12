import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProService } from '../service';
import { createProStore, digest, ConnectionChanged, type ProConfig } from '../store';
import { createProTransport } from '../transport';
import { hostStatus } from '../contracts';

const origin = 'https://market.example';
const token = 'pro_' + 'a'.repeat(64);
const secret = 'pps_' + 'b'.repeat(64);
const instanceId = 'or3dep_' + '1'.repeat(32);
const input = { label: 'Team', role: 'production' as const, deploymentFingerprint: digest(instanceId) };
const pairing = {
    ...input,
    id: 'pp_' + '3'.repeat(32),
    code: 'ABCD-2345',
    expiresAt: '2030-01-01T00:10:00.000Z',
    verificationUrl: origin + '/pro/connect',
};
const started = { pairing, secret, retryAfterMs: 5000 };
const link = {
    siteId: 'site_' + '2'.repeat(32),
    role: input.role,
    label: 'Original site',
    linkExpiresAt: '2030-04-01T00:00:00.000Z',
};
const linked = { status: 'linked', token, link };
const status = {
    ...link,
    purchase: { state: 'owned', includedBefore: '2029-12-01T00:00:00.000Z', support: 'ended' },
};
const remote = vi.fn<typeof fetch>();
let config: ProConfig;
const file = () => join(config.directory, 'pro', 'connection.json');
const service = () => createProService(config);
const store = () => createProStore(config);
const reply = (body: unknown, code = 200) =>
    remote.mockResolvedValueOnce(Response.json(body, { status: code }));
let now = Date.parse('2030-01-01T00:00:00.000Z');
beforeEach(async () => {
    config = {
        registryOrigin: origin,
        instanceId,
        directory: await mkdtemp(join(tmpdir(), 'pro-host-')),
        secret: 'fixture-only',
    };
    remote.mockReset();
    vi.stubGlobal('fetch', remote);
    now = Date.parse('2030-01-01T00:00:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(config.directory, { recursive: true, force: true });
});

async function start(replace = false) {
    reply(started);
    const result = await service().connect({
        label: input.label,
        role: input.role,
        replace,
        revision: (await store().read()).revision,
    });
    expect(result).toMatchObject({
        ok: true,
        value: {
            state: 'pairing',
            pairing: { code: pairing.code, verificationUrl: pairing.verificationUrl },
        },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    return (await store().read()).revision;
}
describe('Pro host contract v1', () => {
    it('persists a pending secret and a linked token through restarts, with passive status and no browser credentials', async () => {
        const revision = await start();
        const raw = await readFile(file(), 'utf8');
        expect(raw).not.toContain(secret);
        expect(raw).not.toContain(pairing.code);
        expect((await stat(file())).mode & 0o777).toBe(0o600);
        await service().poll(revision);
        expect(remote).toHaveBeenCalledTimes(1);
        now += 5000;
        reply(linked);
        reply(status);
        const result = await service().poll(revision);
        expect(result).toMatchObject({
            ok: true,
            value: { state: 'linked', purchase: status.purchase, link },
        });
        expect(JSON.stringify(result)).not.toContain(token);
        expect(await readFile(file(), 'utf8')).not.toContain(token);
        expect((await store().read()).data.active?.token).toBe(token);
        expect(remote.mock.calls[0]).toEqual([
            origin + '/api/v1/pro/pairings',
            expect.objectContaining({
                body: JSON.stringify({
                    role: input.role,
                    label: input.label,
                    deploymentFingerprint: input.deploymentFingerprint,
                }),
            }),
        ]);
        expect(remote.mock.calls[1]).toEqual([
            origin + '/api/v1/pro/pairings/' + pairing.id + '/poll',
            expect.objectContaining({ body: JSON.stringify({ secret }) }),
        ]);
        expect(remote.mock.calls[2]).toEqual([
            origin + '/api/v1/pro/host/status',
            expect.objectContaining({
                method: 'GET',
                headers: { accept: 'application/json', authorization: 'Bearer ' + token },
            }),
        ]);
        for (const [url, options] of remote.mock.calls) {
            expect(options).toMatchObject({ redirect: 'error', credentials: 'omit', cache: 'no-store' });
            expect(String(url)).not.toMatch(/pps_|pro_|ABCD/);
        }
    });
    it('binds origin, deployment, key, role and site to the ciphertext', async () => {
        const snapshot = await store().write(digest(''), { active: { link, token } });
        for (const overrides of [
            { instanceId: 'copied' },
            { secret: 'changed' },
            { registryOrigin: 'https://other.example' },
        ]) {
            expect(await createProStore({ ...config, ...overrides }).read()).toMatchObject({
                unreadable: true,
                data: {},
            });
        }
        const raw = await readFile(file(), 'utf8');
        for (const value of [link.role, link.siteId]) {
            await writeFile(file(), raw.replace(value, 'other'));
            expect(await store().read()).toMatchObject({ unreadable: true, data: {} });
        }
        await expect(store().write(snapshot.revision, {})).rejects.toBeInstanceOf(ConnectionChanged);
        expect(remote).not.toHaveBeenCalled();
    });
    it('prevents stale poll completion after cancellation and revokes the orphan', async () => {
        const revision = await start();
        now += 5000;
        const inflight = Promise.withResolvers<Response>();
        const called = Promise.withResolvers<void>();
        remote.mockImplementationOnce(() => {
            called.resolve();
            return inflight.promise;
        });
        const polling = service().poll(revision);
        await called.promise;
        await service().disconnect({ revision: (await store().read()).revision, cancelPairing: true });
        reply({ disconnected: true });
        inflight.resolve(Response.json(linked));
        await expect(polling).rejects.toBeInstanceOf(ConnectionChanged);
        expect((await store().read()).data.active).toBeUndefined();
        expect(remote.mock.calls.at(-1)?.[0]).toBe(origin + '/api/v1/pro/host/disconnect');
    });
    it('requires explicit replacement, keeps the old link on denial, rotates on approval', async () => {
        const oldToken = 'pro_' + 'c'.repeat(64);
        const prior = await store().write(digest(''), { active: { link, token: oldToken } });
        expect(
            await service().connect({ ...input, replace: false, revision: prior.revision })
        ).toMatchObject({ ok: false, failure: { code: 'pro-link-changed' } });
        const attempt = await start(true);
        now += 5000;
        reply({ status: 'denied' });
        reply(status);
        expect(await service().poll(attempt)).toMatchObject({
            value: { outcome: 'denied', state: 'linked' },
        });
        expect((await store().read()).data.active?.token).toBe(oldToken);
        const second = await start(true);
        now += 5000;
        reply(linked);
        reply({ data: { error: { code: 'pro-link-invalid' } } }, 401);
        reply(status);
        expect(await service().poll(second)).toMatchObject({
            value: { state: 'linked', revokePending: false },
        });
        expect((await store().read()).data.active?.token).toBe(token);
    });
    it('removes local access before attempting unavailable remote revocation', async () => {
        const prior = await store().write(digest(''), { active: { link, token } });
        let during;
        remote.mockImplementationOnce(async () => {
            during = (await store().read()).data.active;
            throw Error(token);
        });
        const result = await service().disconnect({ revision: prior.revision });
        expect(result).toMatchObject({ value: { state: 'disconnected', revokePending: true } });
        expect(during).toBeUndefined();
        expect((await store().read()).data).toEqual({ revokePending: true });
        expect(JSON.stringify(result)).not.toContain(token);
    });
    it('backs off and recovers a lost final response without re-consuming it', async () => {
        const revision = await start();
        now += 5000;
        remote.mockRejectedValueOnce(Error(secret));
        const result = await service().poll(revision);
        expect(result).toMatchObject({ value: { pairing: { retryAfterMs: 7500 } } });
        expect(JSON.stringify(result)).not.toContain(secret);
        now += 7500;
        reply({ status: 'consumed' });
        expect(await service().poll((await store().read()).revision)).toMatchObject({
            value: { outcome: 'consumed', state: 'disconnected' },
        });
        expect((await store().read()).data.pending).toBeUndefined();
    });
    it('does not poll after expiry or silently accept a different role', async () => {
        const revision = await start();
        now += 600000;
        expect(await service().poll(revision)).toMatchObject({ value: { outcome: 'expired' } });
        expect(remote).toHaveBeenCalledTimes(1);
        now -= 600000;
        const retry = await start();
        now += 5000;
        reply({ ...linked, link: { ...link, role: 'development' } });
        reply({ disconnected: true });
        expect(await service().poll(retry)).toMatchObject({ ok: false });
        expect((await store().read()).data.active).toBeUndefined();
    });
    it('separates revocation and inactivity from an outage or mismatched status', async () => {
        const prior = await store().write(digest(''), { active: { link, token } });
        reply({ data: { error: { code: 'pro-link-invalid' } } }, 401);
        expect(await service().status()).toMatchObject({ value: { state: 'revoked' } });
        reply({ ...status, siteId: 'site_' + 'e'.repeat(32) });
        expect(await service().status()).toMatchObject({ failure: { code: 'pro-invalid-response' } });
        reply({ error: { code: 'unavailable' } }, 503);
        expect(await service().status()).toMatchObject({ value: { state: 'offline' } });
        now = Date.parse(link.linkExpiresAt);
        reply({ statusMessage: 'pro-link-invalid' }, 401);
        expect(await service().status()).toMatchObject({ value: { state: 'expired' } });
        expect((await store().read()).revision).toBe(prior.revision);
    });
    it('keeps an outage reminder until the owner acknowledges remote revocation', async () => {
        const prior = await store().write(digest(''), { revokePending: true });
        expect(
            await service().disconnect({ revision: prior.revision, acknowledgeRevocation: true })
        ).toMatchObject({ value: { revokePending: false } });
        expect(remote).not.toHaveBeenCalled();
    });
    it('rejects malformed, oversized, cross-origin, wrong-scope and unexpected replies', async () => {
        for (const bad of ['http://market.example', origin + '/path', 'https://admin@market.example']) {
            expect(await createProTransport(bad).start(input)).toMatchObject({ ok: false });
        }
        const api = createProTransport(origin);
        expect(await api.status('lkl_' + 'a'.repeat(43))).toMatchObject({ ok: false });
        for (const path of ['../../other', 'releases?siteId=other', 'acquisitions?cursor=' + token]) {
            expect(await api.host(token, path, hostStatus)).toMatchObject({ ok: false });
        }
        expect(remote).not.toHaveBeenCalled();
        for (const verificationUrl of [
            origin + '/pro/connect?code=ABCD',
            'https://evil.example/pro/connect',
        ]) {
            reply({ ...started, pairing: { ...pairing, verificationUrl } });
            expect(await api.start(input)).toMatchObject({ ok: false });
        }
        for (const body of [{ ...status, token }, { ...status, siteId: 'other' }, 'x'.repeat(65536)]) {
            reply(body);
            expect(await api.status(token)).toMatchObject({
                ok: false,
                failure: { code: 'pro-invalid-response' },
            });
        }
        reply({ data: { error: { code: 'pro-link-invalid', message: token } } }, 401);
        expect(await api.status(token)).toEqual({
            ok: false,
            failure: { code: 'pro-link-invalid', retryable: false },
        });
    });
});
