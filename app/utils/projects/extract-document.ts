import { policyNumber } from '~~/shared/config/operator-policy';
import type { SourceRevision } from '~~/shared/projects/workspace';

export type Extraction =
    | {
          ok: true;
          text: string;
          partial: boolean;
          locations: SourceRevision['locations'];
      }
    | { ok: false; error: string };
export async function extract(
    blob: Blob,
    name: string,
    signal: AbortSignal,
): Promise<Extraction> {
    signal.throwIfAborted();
    const maxInputMiB = policyNumber('files.indexing.projectInputMaxMiB', 20);
    const timeoutMs = policyNumber('files.indexing.projectTimeoutMs', 30_000);
    if (blob.size > maxInputMiB * 1024 * 1024)
        return {
            ok: false,
            error: `Extractable uploads are limited to ${maxInputMiB} MiB.`,
        };
    const bytes = await blob.arrayBuffer().catch(() => undefined);
    signal.throwIfAborted();
    if (!bytes)
        return { ok: false, error: 'Could not read this file. Try adding it again.' };
    return new Promise((resolve, reject) => {
        const worker = new Worker(
            new URL(
                '../../workers/project-extraction.worker.ts',
                import.meta.url,
            ),
            { type: 'module' },
        );
        const finish = () => {
            clearTimeout(timeout);
            signal.removeEventListener('abort', abort);
            worker.terminate();
        };
        const abort = () => {
            finish();
            reject(new DOMException('Extraction cancelled', 'AbortError'));
        };
        const timeout = setTimeout(() => {
            finish();
            resolve({
                ok: false,
                error: `Extraction exceeded ${timeoutMs / 1000} seconds. Retry or use a smaller document.`,
            });
        }, timeoutMs);
        signal.addEventListener('abort', abort, { once: true });
        worker.onmessage = (event: MessageEvent<Extraction | null | undefined>) => {
            // PDF.js also emits its worker protocol's readiness message on this port.
            // Only our extraction result can complete the intake operation.
            if (typeof event.data?.ok !== 'boolean') return;
            finish();
            resolve(event.data);
        };
        worker.onerror = () => {
            finish();
            resolve({
                ok: false,
                error: 'Could not read this file. Try adding it again.',
            });
        };
        worker.postMessage({
            bytes, name,
            maxText: policyNumber('files.indexing.projectExtractedTextMaxMiB', 2) * 1024 * 1024,
            maxInputMiB,
            maxPages: policyNumber('files.indexing.projectPdfMaxPages', 200),
        }, [bytes]);
    });
}
