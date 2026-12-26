import type { Or3DB } from './client';
import { getWriteTxTableNames } from './util';

/** Keep a post mutation and its sync capture in the same write transaction. */
export function withPostWrite<T>(db: Or3DB, includeTombstones: boolean, write: () => Promise<T>, include: string[] = []): Promise<T> {
    if (typeof db.transaction !== 'function') return write();
    return db.transaction('rw', getWriteTxTableNames(db, 'posts', { includeTombstones, include }), write);
}
