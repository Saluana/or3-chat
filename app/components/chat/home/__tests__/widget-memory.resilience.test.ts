import Dexie, { type Table } from 'dexie';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Memory = typeof import('../widget-memory');
type Row = Record<string, unknown>;

const NAME = 'or3-home-widget-memory';

// Every handle widget-memory creates, with per-handle call counts. The module
// is reloaded for each test so it starts without a cached handle.
let handles: Array<{ table: Table<Row, string>; bulkGet: number; get: number }> = [];
let capture = false;
let memory: Memory;
let opens: ReturnType<typeof vi.spyOn>;
let closes: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
    handles = [];
    const table = Dexie.prototype.table;
    vi.spyOn(Dexie.prototype, 'table').mockImplementation(function (this: Dexie, name: string) {
        const result = table.call(this, name) as Table<Row, string>;
        if (!capture || this.name !== NAME || handles.some(entry => entry.table === result)) return result;
        const entry = { table: result, bulkGet: 0, get: 0 };
        const bulkGet = result.bulkGet.bind(result);
        const get = result.get.bind(result);
        result.bulkGet = ((keys: string[]) => { entry.bulkGet++; return bulkGet(keys); }) as typeof result.bulkGet;
        result.get = ((key: string) => { entry.get++; return get(key); }) as typeof result.get;
        handles.push(entry);
        return result;
    } as typeof Dexie.prototype.table);
    vi.resetModules();
    memory = await import('../widget-memory');
    capture = true;
    opens = vi.spyOn(Dexie.prototype, 'open');
    closes = vi.spyOn(Dexie.prototype, 'close');
});

afterEach(() => {
    capture = false;
    for (const { table } of handles) table.db.close();
    vi.restoreAllMocks();
});

const scope = () => crypto.randomUUID();
// Calls on widget-memory's handles, not on the test's seeding connection.
const own = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.contexts.filter((db: unknown) => handles.some(entry => entry.table.db === db));
// The WebKit failure mode: the connection still reports open, but every
// request on it fails until the page reloads.
const dropped = () => Object.assign(new Error('Connection to Indexed Database server lost. Refresh the page to try again'), { name: 'UnknownError' });

async function seed(rows: Record<string, Row>) {
    capture = false;
    const db = new Dexie(NAME);
    db.version(1).stores({ memory: '' });
    try {
        await db.table('memory').bulkPut(Object.values(rows), Object.keys(rows));
    } finally {
        db.close();
        capture = true;
    }
}

it('performs no extra reads, opens or reconnects on the happy path', async () => {
    const [a, b, c] = [scope(), scope(), scope()];
    await seed({ [a]: { alpha: 1 }, [b]: { beta: true } });
    memory.prefetchWidgetMemories([a, b, c]);
    expect(await Promise.all([a, b, c].map(memory.initialWidgetMemory))).toEqual([{ alpha: 1 }, { beta: true }, {}]);
    expect(await memory.updateMemory(a, { key: 'gamma', value: 'x' })).toEqual({ alpha: 1, gamma: 'x' });
    expect(await memory.readMemory(a)).toEqual({ alpha: 1, gamma: 'x' });

    expect(handles).toHaveLength(1);
    // One batch read, then the update's and the explicit read's own rows.
    expect(handles[0]).toMatchObject({ bulkGet: 1, get: 2 });
    expect(own(opens)).toHaveLength(1);
    expect(own(closes)).toHaveLength(0);
});

it('recovers every scope of a prefetch batch with one reconnect after the handle closes', async () => {
    const [a, b, c] = [scope(), scope(), scope()];
    await seed({ [a]: { alpha: 1 }, [b]: { beta: true } });
    await memory.readMemory(c);
    // A closed handle without implicit auto-open (versionchange, failed reopen).
    handles[0]!.table.db.close();

    memory.prefetchWidgetMemories([a, b, c]);
    expect(await Promise.all([a, b, c].map(memory.initialWidgetMemory))).toEqual([{ alpha: 1 }, { beta: true }, {}]);

    expect(handles).toHaveLength(2);
    expect(handles[1]).toMatchObject({ bulkGet: 1, get: 0 });
    expect(handles[0]!.bulkGet).toBe(1);
});

it('recovers a prefetch batch from a dropped connection that still reports open', async () => {
    const [a, b] = [scope(), scope()];
    await seed({ [a]: { alpha: 1 }, [b]: { beta: 2 } });
    await memory.readMemory(a);
    const stale = handles[0]!.table;
    stale.bulkGet = (() => Promise.reject(dropped())) as unknown as typeof stale.bulkGet;
    expect(stale.db.isOpen()).toBe(true);

    memory.prefetchWidgetMemories([a, b]);
    expect(await Promise.all([a, b].map(memory.initialWidgetMemory))).toEqual([{ alpha: 1 }, { beta: 2 }]);
    expect(handles).toHaveLength(2);
    expect(handles[1]).toMatchObject({ bulkGet: 1, get: 0 });
    // The dropped connection is released, not left open beside the new one.
    expect(stale.db.isOpen()).toBe(false);
});

it('recovers initialWidgetMemory, readMemory and updateMemory with a single reconnect each', async () => {
    const a = scope();
    await seed({ [a]: { alpha: 1 } });

    await memory.readMemory(a);
    handles[0]!.table.db.close();
    expect(await memory.initialWidgetMemory(a)).toEqual({ alpha: 1 });
    expect(handles).toHaveLength(2);

    handles[1]!.table.db.close();
    expect(await memory.readMemory(a)).toEqual({ alpha: 1 });
    expect(handles).toHaveLength(3);

    handles[2]!.table.db.close();
    expect(await memory.readMemory(a, ['alpha', 'beta'])).toEqual({ alpha: 1 });
    expect(handles).toHaveLength(4);

    const stale = handles[3]!.table;
    stale.get = (() => Promise.reject(dropped())) as unknown as typeof stale.get;
    expect(await memory.readMemory(a)).toEqual({ alpha: 1 });
    expect(handles).toHaveLength(5);

    handles[4]!.table.db.close();
    expect(await memory.updateMemory(a, { key: 'beta', value: true }, ['alpha', 'beta'])).toEqual({ alpha: 1, beta: true });
    expect(handles).toHaveLength(6);

    handles[5]!.table.db.close();
    expect(await memory.updateMemory(a, null)).toEqual({});
    expect(handles).toHaveLength(7);
    expect(await memory.readMemory(a)).toEqual({});
    expect(handles).toHaveLength(7);
});

it('retries a failed read only once', async () => {
    const a = scope();
    await memory.readMemory(a);
    const stale = handles[0]!.table;
    stale.get = (() => Promise.reject(dropped())) as unknown as typeof stale.get;
    // The replacement fails as well: the second error reaches the caller.
    const replace = Dexie.prototype.table;
    let replacements = 0;
    Dexie.prototype.table = function (this: Dexie, name: string) {
        const result = replace.call(this, name) as Table<Row, string>;
        if (this.name === NAME) {
            replacements++;
            result.get = (() => Promise.reject(dropped())) as unknown as typeof result.get;
        }
        return result;
    } as typeof Dexie.prototype.table;
    try {
        await expect(memory.readMemory(a)).rejects.toThrow('Connection to Indexed Database server lost');
    } finally {
        Dexie.prototype.table = replace;
    }
    expect(replacements).toBe(1);
});

it('isolates a corrupted row from the other widgets in its prefetch batch', async () => {
    const [bad, good, empty] = [scope(), scope(), scope()];
    await seed({ [bad]: { 'Not A Key': { nested: true } }, [good]: { level: 3 } });

    memory.prefetchWidgetMemories([bad, good, empty]);
    const [failed, ...loaded] = await Promise.allSettled([bad, good, empty].map(memory.initialWidgetMemory));
    expect(loaded).toEqual([{ status: 'fulfilled', value: { level: 3 } }, { status: 'fulfilled', value: {} }]);
    // Only the corrupted widget reports a storage error, after its own read.
    expect(failed).toMatchObject({ status: 'rejected', reason: { name: 'ZodError' } });
    expect(handles).toHaveLength(1);
    expect(handles[0]).toMatchObject({ bulkGet: 1, get: 1 });
    expect(own(closes)).toHaveLength(0);
});

it('does not reconnect for validation or application errors', async () => {
    const a = scope();
    await seed({ [a]: { alpha: 1 } });
    await expect(memory.updateMemory(a, { key: 'beta', value: true }, ['alpha'])).rejects.toThrow('Unknown control');
    await expect(memory.readMemory(a, ['Not A Key'])).rejects.toMatchObject({ name: 'ZodError' });
    await expect(memory.updateMemory(a, { key: 'alpha', value: 'x'.repeat(2000) })).rejects.toMatchObject({ name: 'ZodError' });
    expect(handles).toHaveLength(1);
    expect(own(closes)).toHaveLength(0);
    expect(await memory.readMemory(a)).toEqual({ alpha: 1 });
});
