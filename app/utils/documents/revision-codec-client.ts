import {
    decodeDocumentRevision,
    encodeDocumentRevision,
    type DocumentRevisionSnapshot,
    type DecodableDocumentRevision,
    type EncodedDocumentRevision,
} from './revision-codec';

let worker: Worker | null = null;
let requestCounter = 0;
const WORKER_TIMEOUT_MS = 30_000;
const pending = new Map<string, {
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
}>();

class RevisionWorkerTransportError extends Error {}

function retireWorker(activeWorker: Worker, reason: unknown): void {
    if (worker !== activeWorker) return;
    worker = null;
    activeWorker.terminate();
    const failure = new RevisionWorkerTransportError(reason instanceof Error ? reason.message : 'Revision worker failed.');
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
}

function getWorker(): Worker | null {
    // A cold worker needs a script fetch. The already-loaded codec keeps local
    // checkpoints and revision reads available without that offline dependency.
    if (typeof Worker === 'undefined'
        || (typeof navigator !== 'undefined' && navigator.onLine === false)) return null;
    if (!worker) {
        let activeWorker: Worker;
        try {
            activeWorker = new Worker(
                new URL('../../workers/document-revision.worker.ts', import.meta.url),
                { type: 'module' }
            );
        } catch {
            return null;
        }
        worker = activeWorker;
        activeWorker.addEventListener('message', (event: MessageEvent<{
            id: string;
            result?: unknown;
            error?: string;
        }>) => {
            const request = pending.get(event.data.id);
            if (!request) return;
            pending.delete(event.data.id);
            if (event.data.error) request.reject(new Error(event.data.error));
            else request.resolve(event.data.result);
        });
        activeWorker.addEventListener('error', (event) => retireWorker(activeWorker, event.error ?? new Error('Revision worker failed.')));
        activeWorker.addEventListener('messageerror', () => retireWorker(activeWorker, new Error('Revision worker response could not be read.')));
    }
    return worker;
}

async function callWorker<Request extends object, Result>(
    message: Request, fallback: (request: Request) => Promise<Result>,
): Promise<Result> {
    const activeWorker = getWorker();
    if (!activeWorker) return fallback(message);
    const id = `revision-${++requestCounter}`;
    // Snapshot nested Vue proxies using the revision JSON wire format. Transport
    // retries must use the same snapshot even if the caller has kept editing.
    const payload = JSON.parse(JSON.stringify({ ...message, id })) as Request;
    return new Promise<Result>((resolve, reject) => {
        const timeout = setTimeout(() => retireWorker(activeWorker, new Error('Revision worker timed out.')), WORKER_TIMEOUT_MS);
        pending.set(id, {
            resolve: (value) => { clearTimeout(timeout); resolve(value as Result); },
            reject: (reason) => { clearTimeout(timeout); reject(reason); },
        });
        try {
            activeWorker.postMessage(payload);
        } catch (error) {
            retireWorker(activeWorker, error);
        }
    }).catch((error) => {
        if (!(error instanceof RevisionWorkerTransportError)) throw error;
        return fallback(payload);
    });
}

export function encodeRevisionInWorker(
    snapshot: DocumentRevisionSnapshot
): Promise<EncodedDocumentRevision> {
    return callWorker({ kind: 'encode', snapshot }, request => encodeDocumentRevision(request.snapshot));
}

export function decodeRevisionInWorker(
    encoded: DecodableDocumentRevision
): Promise<DocumentRevisionSnapshot> {
    return callWorker({ kind: 'decode', encoded }, request => decodeDocumentRevision(request.encoded));
}
