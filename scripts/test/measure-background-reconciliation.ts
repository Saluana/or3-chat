// Run with Bun from the host checkout. Measures the production reconciler on SQLite.
import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { registerJobReconciler, registerJobStream, readViewerSnapshot, resetJobViewersForTests } from '../../server/utils/background-jobs/viewers';
import type { BackgroundJob, BackgroundJobProvider } from '../../server/utils/background-jobs/types';

async function measure(spread: boolean, localStream: boolean) {
    resetJobViewersForTests();
    const db = new Database(':memory:');
    db.run('CREATE TABLE jobs(id INTEGER PRIMARY KEY, terminal_at INTEGER)');
    const count = 300;
    for (let id = 0; id < count; id++)
        db.run('INSERT INTO jobs VALUES (?,?)', [id, localStream ? 1500 + (id * 137 % 1000) : 600 + (id * 137 % 600)]);
    const query = db.query<{ terminal_at: number }, [number]>('SELECT terminal_at FROM jobs WHERE id = ?');
    const bins = new Map<number, { attach: number; followup: number }>();
    let inflight = 0, peakInflight = 0, total = 0;
    const latency: number[] = [];
    const start = performance.now();
    async function read(id: number, phase: 'attach' | 'followup') {
        const bucket = Math.floor((performance.now() - start) / 100);
        const bin = bins.get(bucket) ?? { attach: 0, followup: 0 };
        bin[phase]++;
        bins.set(bucket, bin);
        total++;
        peakInflight = Math.max(peakInflight, ++inflight);
        // Two milliseconds of adapter latency make concurrent physical calls observable.
        await Bun.sleep(2);
        const at = query.get(id)!.terminal_at;
        inflight--;
        return { id: String(id), status: performance.now() - start >= at ? 'complete' : 'streaming',
            completedAt: at } as BackgroundJob;
    }
    const adapter = { name: 'sqlite-benchmark', getJob: (id: string) => read(Number(id), 'attach') } as BackgroundJobProvider;
    try {
        await Promise.all(Array.from({ length: count }, async (_, id) => {
            await readViewerSnapshot(adapter, String(id), 'fixture');
            const leaveLive = localStream ? registerJobStream(String(id), () => {}) : undefined;
            await new Promise<void>((resolve, reject) => {
                const stop = registerJobReconciler(String(id), () => read(id, 'followup'), (job, error) => {
                    if (error) { stop(); reject(error); }
                    if (job?.status === 'complete') {
                        latency.push(Math.round(performance.now() - start - job.completedAt!));
                        stop();
                        resolve();
                    }
                }, spread);
            }).finally(() => leaveLive?.());
        }));
        latency.sort((a, b) => a - b);
        const samples = [...bins.values()];
        return { total, peakInflight, peakAttachPer100ms: Math.max(...samples.map(b => b.attach)),
            peakFollowupPer100ms: Math.max(...samples.map(b => b.followup)),
            peakCombinedPer100ms: Math.max(...samples.map(b => b.attach + b.followup)),
            p95: latency[Math.ceil(count * .95) - 1]!, p99: latency[Math.ceil(count * .99) - 1]! };
    } finally { db.close(); }
}
async function verifyViewerHandoff() {
    const job = { id: 'handoff', status: 'complete', content: 'Saved answer' } as BackgroundJob;
    let release!: (value: BackgroundJob) => void;
    const wait = new Promise<BackgroundJob>(resolve => { release = resolve; });
    const leave = registerJobReconciler(job.id, () => wait, () => {});
    const terminal = Promise.withResolvers<BackgroundJob | null>();
    const remaining = registerJobReconciler(job.id, async () => job, terminal.resolve);
    await Bun.sleep(1);
    leave();
    assert.equal((await terminal.promise)?.content, job.content);
    remaining();
    release(job);

    let physical = 0;
    const blockers: Array<() => void> = [];
    for (let attempt = 0; attempt < 20; attempt++) {
        const detach = registerJobReconciler('non-cancellable', async () => {
            physical++;
            await new Promise<void>(resolve => blockers.push(resolve));
            return job;
        }, () => {});
        await Bun.sleep(1);
        detach();
    }
    assert.equal(physical, 2);
    for (const finish of blockers) finish();
    return { handoffTerminal: 'Saved answer', reconnects: 20, physicalStuckReads: physical };
}
const pairs = [];
// Keep the process alive while the production poll timers are unref'ed.
const keepAlive = setInterval(() => {}, 2000);
try {
    const viewerHandoff = await verifyViewerHandoff();
    for (const localStream of [true, false]) {
        for (let i = 0; i < 3; i++) pairs.push({ intervalMs: localStream ? 1000 : 300,
            immediate: await measure(false, localStream), spread: await measure(true, localStream) });
    }
    console.log(JSON.stringify({ jobs: 300, viewerHandoff, pairs }, null, 2));
    for (const { immediate, spread } of pairs) {
        assert.ok(spread.peakCombinedPer100ms < immediate.peakCombinedPer100ms);
        assert.ok(spread.p95 - immediate.p95 <= 100 && spread.p99 - immediate.p99 <= 100);
    }
} finally { clearInterval(keepAlive); }
