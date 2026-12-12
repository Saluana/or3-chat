import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { encodeReleaseMetadata, type ReleaseMetadataDocument } from '../../../shared/plugins/acquisition/release-metadata';
import type { ProGuidanceItem } from '../../../shared/pro/guidance';
import { exactVersion, type ProCompatibilityItem } from '../../../shared/pro/compatibility';

type Release = { document: ReleaseMetadataDocument; bytes: Uint8Array };
const hex = (size: number) => randomBytes(size).toString('hex');
const error = (status: number, code: string) => Response.json({ error: { code } }, { status });

/** Local counterpart of Marketplace's pro-host.test.ts. Only the runner holds private keys.
 * The site ledger outlives pairing tokens. Never log credentials, URLs or request bodies. */
export async function createProHost(publish: (version: string, publishedAt: string) => Promise<Release>) {
    const now = Date.now();
    const date = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
    // Eligibility ended three years ago. Pairings and newly issued receipts use real time.
    const year = 365 * 1440;
    const includedBefore = date(-3 * year);
    const releases = await Promise.all([publish('2.0.0', date(-5)), publish('1.1.0', date(-3 * year - 1440)), publish('1.0.0', date(-4 * year))]);
    const included = releases.filter(r => r.document.publishedAt < includedBefore);
    const siteId = 'site_' + hex(16);
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const keyId = 'site-receipts';
    const publicKeyJwk = publicKey.export({ format: 'jwk' });
    const key = { keyId, publicKeyJwk, algorithm: 'ed25519', status: 'active', createdAt: date(-30), retiredAt: null };
    function save({ document }: Release, issuer: string) {
        const { signature: _, ...unsigned } = document;
        const payload = {
            schema: 'or3-site-acquisition-v1', issuer, siteId, acquisitionId: 'pa_' + hex(16),
            releaseId: document.releaseId, pluginId: document.pluginId, version: document.version,
            artifactDigest: document.archiveSha256, sourceDigest: document.sourceSha256,
            envelopeDigest: createHash('sha256').update(encodeReleaseMetadata(unsigned)).digest('hex'),
            acquiredAt: new Date().toISOString(),
        };
        const signature = sign(null, Buffer.concat([Buffer.from('or3-site-acquisition-v1\n'), encodeReleaseMetadata(payload)]), privateKey);
        return { payload, algorithm: 'ed25519', keyId, signature: signature.toString('base64url') };
    }
    const saved = new Map<string, ReturnType<typeof save>>();
    let pending: { id: string; secret: string; code: string; approved: boolean } | undefined;
    let token: string | undefined;
    let link: { role: string; label: string; siteId: string; linkExpiresAt: string } | undefined;
    let corrupt = false;
    const routes: Record<string, number> = {};
    const counts = { routes, requests: 0, claims: 0, reads: 0, artifacts: 0 };
    async function handle(request: Request, online: boolean): Promise<Response | undefined> {
        const { origin, pathname, searchParams } = new URL(request.url);
        const post = request.method === 'POST';
        if (pathname === '/test/counts') return Response.json(counts);
        if (pathname === '/test/corrupt' && post) {
            corrupt = await request.text() === 'true';
            return Response.json({ corrupt });
        }
        if (pathname === '/test/approve' && post) {
            if (!pending || pending.code !== await request.text()) return error(400, 'wrong-code');
            pending.approved = true;
            return Response.json({ approved: true });
        }
        // Count attempted requests even during outages. Keep identifiers and queries out of diagnostics.
        const route = pathname.split('/').map(segment =>
            /^(api|v1|catalog|trust|checkpoint|receipt-keys|releases|metadata|artifacts|pro|pairings|poll|host|status|guidance|compatibility|disconnect|acquisitions|artifact)$/.test(segment)
                ? segment : ':id').slice(1).join('/');
        routes[route] = (routes[route] ?? 0) + 1;
        counts.requests++;
        if (!online) return error(503, 'offline');
        if (pathname === '/api/v1/catalog/trust/receipt-keys') return Response.json({ keys: [key] });
        if (!pathname.startsWith('/api/v1/pro/')) return;
        if (['cookie', 'origin', 'x-or3-library-token'].some(h => request.headers.has(h)) || searchParams.has('siteId'))
            return error(400, 'pro-invalid-input');
        const path = pathname.slice('/api/v1/pro/'.length);
        if (path === 'pairings' && post) {
            const { label, role, deploymentFingerprint } = await request.json() as Record<string, string>;
            if (!label || !role || !/^[a-f0-9]{64}$/.test(deploymentFingerprint ?? '')) return error(400, 'pro-invalid-input');
            const id = 'pp_' + hex(16);
            const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
            const group = () => Array.from(randomBytes(4), byte => letters[byte % letters.length]).join('');
            const code = group() + '-' + group();
            pending = { id, secret: 'pps_' + hex(32), code, approved: false };
            link = { label, role, siteId, linkExpiresAt: date(90 * 1440) };
            return Response.json({ pairing: { id, code, label, role, deploymentFingerprint,
                verificationUrl: origin + '/pro/connect', expiresAt: new Date(Date.now() + 600_000).toISOString() },
                secret: pending.secret, retryAfterMs: 5000 });
        }
        if (pending && path === 'pairings/' + pending.id + '/poll' && post) {
            if ((await request.json() as { secret: string }).secret !== pending.secret) return error(403, 'wrong-secret');
            if (!pending.approved) return Response.json({ status: 'pending', retryAfterMs: 5000 });
            pending = undefined;
            token = 'pro_' + hex(32);
            return Response.json({ status: 'linked', token, link });
        }
        if (!link || !token || request.headers.get('authorization') !== 'Bearer ' + token) return error(401, 'pro-link-invalid');
        const status = { ...link, purchase: { state: 'owned', support: 'ended', includedBefore } };
        if (path === 'host/status' && !post) return Response.json(status);
        if (path === 'host/disconnect' && post) {
            token = undefined;
            return Response.json({ disconnected: true });
        }
        if (!post && (path === 'host/guidance' || path === 'host/compatibility')) {
            const guidance = path === 'host/guidance';
            const chatVersion = searchParams.get('chatVersion') ?? '';
            const size = searchParams.get('limit') ?? '20';
            if ((!guidance && !exactVersion(chatVersion)) || !/^(?:[1-9]|[1-4]\d|50)$/.test(size) ||
                [...searchParams.keys()].some(k => (k !== 'limit' && (guidance || k !== 'chatVersion')) ||
                    searchParams.getAll(k).length !== 1)) return error(400, 'pro-invalid-input');
            // The Chat client requests 20 or 50. Don't silently truncate a smaller page.
            if (Number(size) < releases.length) return error(400, 'pro-invalid-input');
            if (guidance) {
                const items = releases.map(({ document: { releaseId, pluginId, version, publishedAt } }): ProGuidanceItem => ({
                    releaseId, pluginId, version, publishedAt, firstPublishedAt: releases.at(-1)!.document.publishedAt,
                    acquisitionId: saved.get(releaseId)?.payload.acquisitionId ?? null,
                    state: publishedAt < includedBefore ? 'included' : 'outside-window',
                    blockReason: null, access: { free: false, individual: true, plusIncluded: false },
                }));
                return Response.json({ status, items, nextCursor: null });
            }
            const items = releases.map(({ document }): ProCompatibilityItem => {
                const { signature: _, ...unsigned } = document;
                const { releaseId, pluginId, version } = document;
                const envelopeDigest = createHash('sha256').update(encodeReleaseMetadata(unsigned)).digest('hex');
                const failed = chatVersion === '0.4.0' && version === '1.0.0';
                return {
                    releaseId, pluginId, version, envelopeDigest, safety: 'ok', details: null,
                    outcome: failed ? 'failed' : 'untested', testedAt: failed ? date(-1) : null,
                    configuration: failed ? 'SQLite and local file storage' : null,
                    evidenceSha256: failed ? createHash('sha256').update(chatVersion + envelopeDigest + 'failed').digest('hex') : null,
                    requiredChanges: failed ? ['Review a compatible Field Notes release before upgrading.'] : [],
                    permissionsAdded: [], permissionsRemoved: [],
                    backup: 'Snapshot the extensions volume and workspace database together.',
                    rollback: 'Restore the previous Chat build and matching snapshot.',
                };
            });
            return Response.json({ status, chatVersion, items, nextCursor: null });
        }
        if (!post && (path === 'host/releases' || path === 'host/acquisitions')) {
            const history = path === 'host/acquisitions';
            const rows = included.flatMap(({ document: { releaseId, pluginId, version, publishedAt } }) => {
                const p = saved.get(releaseId)?.payload;
                return history && !p ? [] : [{ releaseId, pluginId, version, publishedAt, available: true,
                    reason: 'publication', acquisitionId: p?.acquisitionId ?? null, ...(history && p ? { acquiredAt: p.acquiredAt } : {}) }];
            });
            return Response.json({ status, [history ? 'acquisitions' : 'releases']: rows, nextCursor: null });
        }
        if (path === 'host/acquisitions' && post) {
            const body = await request.json() as { releaseId: string };
            if (Object.keys(body).join() !== 'releaseId') return error(400, 'pro-invalid-input');
            const item = included.find(r => r.document.releaseId === body.releaseId);
            if (!item) return error(403, 'pro-release-outside-window');
            counts.claims++;
            const receipt = saved.get(body.releaseId) ?? save(item, origin);
            saved.set(body.releaseId, receipt);
            return Response.json({ receipt, release: item.document });
        }
        const match = /^host\/acquisitions\/(pa_[a-f0-9]{32})(\/artifact)?$/.exec(path);
        const item = match && included.find(r => saved.get(r.document.releaseId)?.payload.acquisitionId === match[1]);
        if (post || !item) return error(404, 'missing');
        if (match[2]) {
            counts.artifacts++;
            return new Response(corrupt ? new Uint8Array([1, 2, 3]) : new Uint8Array(item.bytes));
        }
        counts.reads++;
        return Response.json({ receipt: saved.get(item.document.releaseId), release: item.document });
    }
    return { handle };
}
