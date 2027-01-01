import { createHash, randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { createError } from 'h3';
import { withdrawStoredMac } from './runtime';
import type { LinkOffer } from '../../packages/agent-link/src/contract/linking';
import { makeRoute, readRoute } from '../../packages/agent-link/src/providers/iroh/route';
import { availableForClaim, claimableRemoteName, remoteLabel, validRemoteName, workspaceSite, type EnrollmentRequest, type RemoteSettings, type RenewRequest } from '../../shared/remote-access/hosted';

export const secret = () => randomBytes(32).toString('base64url');
export const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
export const denied = () => createError({ statusCode: 403, statusMessage: 'Remote access unavailable' });
export const missing = () => createError({ statusCode: 404, statusMessage: 'Not found' });
const conflict = () => createError({ statusCode: 409, statusMessage: 'Review your connected Mac and try again.' });
const LEASE = 5 * 60_000;
const APPROVAL = 5 * 60_000;
export const SESSION = 24 * 60 * 60_000;

export interface Binding {
    slug: string;
    owner: string;
    installationId: string;
    hostKey: string;
    revision: number;
    mode: 'private' | 'shared';
    sharingGeneration: number;
    expiresAt: number;
    planEnd: number;
    endpoint: string | null;
    customOrigin: number;
}
type Approval = ({ kind: 'mac' } & EnrollmentRequest | { kind: 'device'; slug: string; alias?: string; site?: string; revision: number; verifierHash: string; approvalHash?: string }) &
    { expiresAt: number; approvedBy?: string; approvedRevision?: number };
interface Session { slug: string; alias?: string; site?: string; revision: number; expiresAt: number }
interface RelayEntry extends Session {
    kind: 'host' | 'device';
    sessionKey?: string;
    proof?: { hash: string; expiresAt: number };
}
const prune = (map: Map<string, { expiresAt: number }>, now: number) => {
    for (const [key, value] of map) if (value.expiresAt <= now) map.delete(key);
    if (map.size >= 10_000) throw createError({ statusCode: 503, statusMessage: 'Please try again later.' });
};

/**
 * The hosted billing database is the sole authority for the lease. Only the binding and its
 * version survive a process restart. Pending grants, relay admissions and offers expire closed.
 */
export class RemoteDirectory {
    private readonly approvals = new Map<string, Approval>();
    private readonly sessions = new Map<string, Session>();
    private readonly relay = new Map<string, RelayEntry>();
    private readonly offers = new Map<string, LinkOffer>();
    onDisableAddress?: (slug: string) => void;
    onWithdraw?: (slug: string) => void;

    constructor(
        private readonly db: Database.Database,
        readonly cloudOrigin: string,
        readonly shared: boolean,
        private readonly paidUntil: (userId: string, now: number) => number,
        private readonly nextSlug = () => 'm-' + randomBytes(6).toString('hex'),
        readonly workspaceOrigin = '',
    ) {
        if (workspaceOrigin && workspaceOrigin !== workspaceSite(cloudOrigin)) throw new Error('Invalid remote workspace site');
        db.exec(`CREATE TABLE IF NOT EXISTS remote_mac_bindings (
            slug TEXT PRIMARY KEY, owner TEXT UNIQUE, installationId TEXT UNIQUE,
            hostKey TEXT UNIQUE, credentialHash TEXT UNIQUE, revision INTEGER NOT NULL,
            mode TEXT NOT NULL DEFAULT 'private' CHECK (mode IN ('private','shared')),
            sharingGeneration INTEGER NOT NULL DEFAULT 0, expiresAt INTEGER NOT NULL DEFAULT 0,
            planEnd INTEGER NOT NULL DEFAULT 0, endpoint TEXT UNIQUE,
            customOrigin INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS remote_mac_addresses (
            name TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE REFERENCES remote_mac_bindings(slug),
            enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
        )`);
        // Old builds can only pair at the generated address. Keep forwarding until a capable Mac renews.
        const columns = db.pragma('table_info(remote_mac_bindings)') as { name: string }[];
        if (!columns.some(column => column.name === 'customOrigin'))
            db.exec('ALTER TABLE remote_mac_bindings ADD COLUMN customOrigin INTEGER NOT NULL DEFAULT 0');
    }

    origin(slug: string, site = this.cloudOrigin) { return 'https://' + slug + '.' + new URL(site).hostname; }

    // Keep the generated binding stable for local identities, even when a
    // newer Mac advertises links on a separate site. 0 = generated only,
    // 1 = aliases on Cloud, 2 = both sites.
    private preferredSite(capable: boolean, name?: string) {
        if (capable && this.workspaceOrigin && (!name || claimableRemoteName(name))) return this.workspaceOrigin;
    }

    byOwner(owner: string) {
        return this.db.prepare('SELECT * FROM remote_mac_bindings WHERE owner = ?').get(owner) as Binding | undefined;
    }
    private byName(slug: string) {
        return this.db.prepare('SELECT * FROM remote_mac_bindings WHERE slug = ? AND credentialHash IS NOT NULL')
            .get(slug) as Binding | undefined;
    }
    reserved(slug: string) {
        return !!this.db.prepare('SELECT 1 FROM remote_mac_bindings WHERE slug = ? AND owner IS NOT NULL').get(slug);
    }
    // Also used when the owner reserves a name before connecting their first Mac.
    // Only a successful enrollment can populate the credential or activate this binding.
    private reserveBinding(owner: string) {
        for (let i = 0; i < 8; i++) {
            const slug = this.nextSlug();
            if (/^m-[0-9a-f]{12}$/.test(slug) &&
                this.db.prepare('INSERT OR IGNORE INTO remote_mac_bindings(slug, owner, revision) VALUES (?, ?, 0)').run(slug, owner).changes)
                return slug;
        }
        throw conflict();
    }
    private address(slug: string) {
        const row = this.db.prepare('SELECT name, enabled FROM remote_mac_addresses WHERE slug=?').get(slug) as
            { name: string; enabled: number } | undefined;
        return row ? { name: row.name, enabled: !!row.enabled } : null;
    }
    settings(owner: string, now: number): RemoteSettings {
        const row = this.byOwner(owner);
        const end = this.paidUntil(owner, now);
        const address = row ? this.address(row.slug) : null;
        const site = this.preferredSite(!row?.installationId || row.customOrigin === 2, address?.name);
        return {
            workspaceSite: site,
            origin: row?.installationId ? this.origin(row.slug, site) : null,
            revision: row?.installationId ? row.revision : null,
            paid: Number.isSafeInteger(end) && end > now,
            address,
        };
    }
    private checkName(owner: string, name: string) {
        const row = this.byOwner(owner);
        const mine = row && this.address(row.slug);
        if (!availableForClaim(name) && mine?.name !== name) throw createError({ statusCode: 400, statusMessage: 'Choose another name.' });
        if (mine ? mine.name !== name : this.db.prepare('SELECT 1 FROM remote_mac_addresses WHERE name=?').get(name))
            throw createError({ statusCode: 409, statusMessage: 'Address unavailable.' });
        return row;
    }
    nameAvailable(owner: string, name: string, now: number) {
        this.requirePaid(owner, now);
        this.checkName(owner, name);
        return { available: true };
    }
    setAddress(owner: string, name: string, enabled: boolean, now: number) {
        this.requirePaid(owner, now);
        // Recheck under the write lock. Disabled or retired links must never point to someone else.
        const settings = this.db.transaction(() => {
            const row = this.checkName(owner, name);
            if (!enabled && (!row || !this.address(row.slug))) throw conflict();
            const slug = row?.slug ?? this.reserveBinding(owner);
            this.db.prepare(`INSERT INTO remote_mac_addresses(name, slug, enabled) VALUES (?, ?, ?)
                ON CONFLICT(slug) DO UPDATE SET enabled=excluded.enabled`).run(name, slug, Number(enabled));
            return this.settings(owner, now);
        }).immediate();
        if (!enabled) {
            for (const [key, session] of this.sessions) if (session.alias === name) this.endSession(key);
            for (const [key, item] of this.approvals) if (item.kind === 'device' && item.alias === name) this.approvals.delete(key);
            this.onDisableAddress?.(this.byOwner(owner)!.slug);
        }
        return settings;
    }
    resolveHost(host: string, now: number): { slug: string; alias?: string; site?: string; legacy?: boolean } | undefined {
        const site = this.workspaceOrigin && remoteLabel(host, this.workspaceOrigin) ? this.workspaceOrigin : undefined;
        const name = remoteLabel(host, site ?? this.cloudOrigin);
        if (!name) return;
        if (name.startsWith('m-')) {
            if (!site) return this.reserved(name) ? { slug: name } : undefined;
            return this.byName(name)?.customOrigin === 2 ? { slug: name, site } : undefined;
        }
        const target = this.addressTarget(name, now);
        if (!site || !target) return target;
        if (this.preferredSite(this.byName(target.slug)?.customOrigin === 2, name)) return { ...target, site };
    }
    addressTarget(name: string, now: number) {
        if (!validRemoteName(name)) return;
        const row = this.db.prepare(`SELECT b.slug, b.owner, b.customOrigin FROM remote_mac_addresses a JOIN remote_mac_bindings b USING(slug)
            WHERE a.name=? AND a.enabled=1 AND b.credentialHash IS NOT NULL AND b.owner IS NOT NULL AND b.planEnd>?`)
            .get(name, now) as { slug: string; owner: string; customOrigin: number } | undefined;
        if (!row) return;
        const end = this.paidUntil(row.owner, now);
        if (Number.isSafeInteger(end) && end > now) return { slug: row.slug, alias: name, legacy: !row.customOrigin };
    }
    private requirePaid(owner: string, now: number) {
        const end = this.paidUntil(owner, now);
        if (end <= now || !Number.isSafeInteger(end)) {
            const row = this.byOwner(owner);
            if (row?.installationId) this.withdraw(row);
            throw createError({ statusCode: 402, statusMessage: 'A paid OR3 plan is required.' });
        }
        return end;
    }

    start(input: EnrollmentRequest | { slug: string; alias?: string; site?: string; verifierHash: string }, now: number) {
        if ('slug' in input && input.site !== undefined && (!this.workspaceOrigin || input.site !== this.workspaceOrigin)) throw denied();
        if ('slug' in input && input.alias && this.addressTarget(input.alias, now)?.slug !== input.slug) throw denied();
        prune(this.approvals, now);
        const expiresAt = now + APPROVAL;
        const requestId = secret();
        const item: Approval = 'slug' in input
            ? { kind: 'device', ...input, revision: this.active(input.slug, now).revision, expiresAt }
            : { kind: 'mac', ...input, expiresAt };
        this.approvals.set(digest(requestId), item);
        const fragment = item.kind === 'device' ? 'device' : 'request';
        return { requestId, expiresAt, authorizeUrl: this.cloudOrigin + '/remote-access/authorize#' + fragment + '=' + requestId };
    }
    private request(requestId: string, now: number) {
        const item = this.approvals.get(digest(requestId));
        if (!item || item.expiresAt <= now) throw denied();
        return item;
    }
    preview(requestId: string, owner: string, now: number) {
        const item = this.request(requestId, now);
        if (item.approvedBy) throw denied();
        this.requirePaid(owner, now);
        if (item.kind === 'device') {
            const host = this.active(item.slug, now);
            if (host.owner !== owner || host.revision !== item.revision ||
                (item.alias && this.addressTarget(item.alias, now)?.slug !== item.slug)) throw denied();
            return { kind: item.kind, origin: this.origin(item.alias ?? item.slug, item.site) };
        }
        const old = this.byOwner(owner);
        if (old?.installationId && (old.installationId !== item.installationId || old.hostKey !== item.hostKey)) throw conflict();
        return { kind: item.kind, installationId: item.installationId };
    }
    approve(requestId: string, owner: string, now: number) {
        this.preview(requestId, owner, now);
        const item = this.request(requestId, now);
        item.approvedBy = owner;
        item.approvedRevision = this.byOwner(owner)?.revision ?? 0;
        if (item.kind === 'mac') return { approved: true };
        const approval = secret();
        item.approvalHash = digest(approval);
        return { approved: true, returnUrl: this.origin(item.alias ?? item.slug, item.site) +
            '/#device=' + requestId + '&approval=' + approval };
    }
    exchange(requestId: string, verifier: string, slug: string | null, now: number, alias?: string, site?: string, approval?: string) {
        const item = this.request(requestId, now);
        if (digest(verifier) !== item.verifierHash || (item.kind === 'device' ? item.slug !== slug || item.alias !== alias || item.site !== site : slug !== null)) throw denied();
        const owner = item.approvedBy;
        if (!owner) return { pending: true } as const;
        if (item.kind === 'device' && (!approval || digest(approval) !== item.approvalHash)) throw denied();
        this.approvals.delete(digest(requestId));
        const planEnd = this.requirePaid(owner, now);
        if (item.kind === 'device') {
            const host = this.active(item.slug, now);
            if (host.owner !== owner || host.revision !== item.revision) throw denied();
            prune(this.sessions, now);
            const cookie = secret();
            this.sessions.set(digest(cookie), { slug: item.slug, alias, site, revision: item.revision, expiresAt: now + SESSION });
            return { pending: false, cookie } as const;
        }
        const credential = secret();
        const binding = this.db.transaction(() => {
            const old = this.byOwner(owner);
            if ((old?.revision ?? 0) !== item.approvedRevision) throw conflict();
            const collision = this.db.prepare('SELECT 1 FROM remote_mac_bindings WHERE owner <> ? AND (installationId = ? OR hostKey = ?)')
                .get(owner, item.installationId, item.hostKey);
            if (collision) throw conflict();
            if (!old) this.reserveBinding(owner);
            this.db.prepare(`UPDATE remote_mac_bindings SET installationId=?, hostKey=?, credentialHash=?,
                mode='private', revision=revision+1, sharingGeneration=0, customOrigin=0, endpoint=NULL, expiresAt=0, planEnd=? WHERE owner=?`)
                .run(item.installationId, item.hostKey, digest(credential), planEnd, owner);
            const row = this.byOwner(owner);
            if (!row) throw conflict();
            return row;
        }).immediate();
        this.drop(binding.slug);
        return { pending: false, binding, credential, expiresAt: Math.min(now + LEASE, planEnd) } as const;
    }

    private drop(slug: string) {
        for (const [id, reg] of this.relay) if (reg.slug === slug) this.relay.delete(id);
        for (const [id, session] of this.sessions) if (session.slug === slug) this.sessions.delete(id);
        this.offers.delete(slug);
        this.onWithdraw?.(slug);
    }
    uses(db: Database.Database) { return db === this.db; }
    withdraw(row: Binding, retire = false) {
        if (!withdrawStoredMac(this.db, row, retire)) throw conflict();
        this.drop(row.slug);
    }
    host(credential: string, revision: number, now: number, disconnect = false) {
        const row = this.db.prepare('SELECT * FROM remote_mac_bindings WHERE credentialHash=?')
            .get(digest(credential)) as Binding | undefined;
        if (!row || row.revision !== revision) throw denied();
        if (!disconnect) {
            // Billing reconciliation moves this boundary for continuous coverage only.
            if (row.planEnd <= now) {
                this.withdraw(row);
                throw denied();
            }
            row.planEnd = this.requirePaid(row.owner, now);
        }
        return row;
    }
    active(slug: string, now: number) {
        const row = this.byName(slug);
        if (!row || !row.endpoint || row.expiresAt <= now || row.planEnd <= now) throw missing();
        this.requirePaid(row.owner, now);
        return row;
    }
    admit(row: Binding, id: string, kind: RelayEntry['kind'], now: number, cookie?: string) {
        if (kind === 'host' && row.endpoint && row.endpoint !== id) throw denied();
        const sessionKey = cookie ? digest(cookie) : undefined;
        const session = sessionKey && this.sessions.get(sessionKey);
        if (kind === 'device' && (!session || session.slug !== row.slug || session.revision !== row.revision ||
            session.expiresAt <= now || row.expiresAt <= now)) throw denied();
        prune(this.relay, now);
        const key = digest(id);
        const mine = [...this.relay.values()].filter(v => v.slug === row.slug && v.kind === kind);
        const previous = this.relay.get(key);
        if (previous && (previous.slug !== row.slug || previous.kind !== kind || previous.revision !== row.revision)) throw denied();
        if (!previous && mine.length >= (kind === 'host' ? 1 : 32)) throw denied();
        const expiresAt = Math.min(row.planEnd, now + LEASE, session ? Math.min(row.expiresAt, session.expiresAt) : Infinity);
        const entry: RelayEntry = { slug: row.slug, revision: row.revision, expiresAt, kind, sessionKey };
        this.relay.set(key, entry);
        if (kind === 'host') return { expiresAt };
        // Even a direct connection must prove this browser still owns the cloud session.
        const grant = secret();
        entry.proof = { hash: digest(grant), expiresAt: Math.min(expiresAt, now + 60_000) };
        return { expiresAt, grant };
    }
    private activeSession(key: string, row: Binding, now: number) {
        const session = this.sessions.get(key);
        if (session && session.slug === row.slug && session.revision === row.revision && session.expiresAt > now)
            return session;
    }
    validate(row: Binding, grant: string, now: number) {
        if (!row.endpoint || row.expiresAt <= now) throw denied();
        const hash = digest(grant);
        for (const entry of this.relay.values()) {
            if (entry.slug !== row.slug || entry.revision !== row.revision || !entry.sessionKey ||
                entry.proof?.hash !== hash || entry.proof.expiresAt <= now) continue;
            delete entry.proof;
            const session = this.activeSession(entry.sessionKey, row, now);
            if (session) return { session: entry.sessionKey, expiresAt: session.expiresAt,
                ...((session.alias || session.site) && { origin: this.origin(session.alias ?? session.slug, session.site) }) };
        }
        throw denied();
    }
    admits(id: string, now: number) {
        const reg = this.relay.get(digest(id));
        if (!reg || reg.expiresAt <= now) return false;
        const row = this.byName(reg.slug);
        return !!row && row.revision === reg.revision && row.planEnd > now &&
            (reg.kind === 'host' || row.expiresAt > now) && this.paidUntil(row.owner, now) > now;
    }

    renew(row: Binding, request: RenewRequest, relayUrl: string, now: number, nativeAddress = false, splitSite = false) {
        if (request.mode === 'shared' && !this.shared) throw denied();
        if (request.sharingGeneration < row.sharingGeneration ||
            (request.mode !== row.mode && request.sharingGeneration === row.sharingGeneration)) throw conflict();
        let endpoint: string;
        try {
            endpoint = readRoute(request.route, relayUrl).id;
            if (request.route.data !== makeRoute(endpoint, relayUrl).data ||
                (request.offer && request.offer.route.data !== request.route.data)) throw denied();
        } catch { throw denied(); }
        if (row.endpoint && endpoint !== row.endpoint) throw conflict();
        this.admit(row, endpoint, 'host', now);
        const expiresAt = Math.min(now + LEASE, row.planEnd);
        const result = this.db.prepare(`UPDATE remote_mac_bindings SET mode=?, sharingGeneration=?, endpoint=?,
            planEnd=?, expiresAt=?, customOrigin=? WHERE slug=? AND revision=? AND sharingGeneration=? AND mode=?`)
            .run(request.mode, request.sharingGeneration, endpoint, row.planEnd, expiresAt, nativeAddress && splitSite ? 2 : Number(nativeAddress), row.slug, row.revision, row.sharingGeneration, row.mode);
        if (!result.changes) throw conflict();
        if (request.mode !== row.mode || request.sharingGeneration !== row.sharingGeneration) this.onWithdraw?.(row.slug);
        if (request.offer && request.offer.endsAt > now) this.offers.set(row.slug, request.offer);
        else this.offers.delete(row.slug);
        const expiredSessions = (request.sessions ?? []).filter(key => !this.activeSession(key, row, now));
        const address = this.address(row.slug);
        return { origin: this.origin(row.slug), workspaceSite: this.preferredSite(nativeAddress && splitSite, address?.name),
            addressName: address?.enabled ? address.name : undefined,
            revision: row.revision, relayUrl, expiresAt, sharedAvailable: this.shared, expiredSessions };
    }
    device(cookie: string, slug: string, now: number, alias?: string, site?: string) {
        const session = this.sessions.get(digest(cookie));
        if (!session || session.expiresAt <= now || session.slug !== slug || session.alias !== alias || session.site !== site) throw denied();
        const row = this.active(slug, now);
        if (session.revision !== row.revision) throw denied();
        const offer = this.offers.get(slug);
        return { row, offer: offer && offer.endsAt > now ? offer : undefined };
    }
    logout(cookie: string, slug: string, alias?: string, site?: string) {
        const key = digest(cookie);
        const session = this.sessions.get(key);
        if (session?.slug === slug && session.alias === alias && session.site === site) this.endSession(key);
    }
    private endSession(key: string) {
        if (!this.sessions.delete(key)) return;
        for (const [id, entry] of this.relay) if (entry.sessionKey === key) this.relay.delete(id);
    }
}
