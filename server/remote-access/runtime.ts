import type Database from 'better-sqlite3';
import type { Binding, RemoteDirectory } from './directory';

/** Only the first-party hosted billing module may install an issuer. */
let active: RemoteDirectory | undefined;
export function installRemoteDirectory(directory: RemoteDirectory) {
    if (active) throw new Error('Remote directory already installed.');
    active = directory;
    return () => { if (directory === active) active = undefined; };
}
export const remoteDirectory = () => active;

export function withdrawStoredMac(db: Database.Database, row: Binding, retire: boolean) {
    return db.prepare(`UPDATE remote_mac_bindings SET owner=?, installationId=NULL, hostKey=NULL,
        credentialHash=NULL, endpoint=NULL, expiresAt=0, planEnd=0, mode='private', revision=revision+1
        WHERE slug=? AND revision=?`).run(retire ? null : row.owner, row.slug, row.revision).changes;
}

/** Called inside the same transaction as the billing change. Existing bindings
 * still need retirement when the operator has disabled the directory. */
export function reconcileMacBilling(db: Database.Database, owner: string, change:
    'retire' | 'withdraw' | { now: number; coveredFrom: number; paidUntil: () => number }) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_mac_bindings'").get()) return;
    const row = db.prepare('SELECT * FROM remote_mac_bindings WHERE owner=?').get(owner) as Binding | undefined;
    if (!row || (!row.installationId && change !== 'retire')) return;
    if (typeof change === 'object' && row.planEnd >= change.coveredFrom) {
        const end = change.paidUntil();
        if (Number.isSafeInteger(end) && end > change.now) {
            // Continuity can extend the plan while the Mac sleeps, never its live lease.
            db.prepare('UPDATE remote_mac_bindings SET planEnd=?, expiresAt=min(expiresAt,?) WHERE owner=?')
                .run(end, end, owner);
            return;
        }
    }
    if (active?.uses(db)) active.withdraw(row, change === 'retire');
    else withdrawStoredMac(db, row, change === 'retire');
}
