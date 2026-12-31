/**
 * Response bodies from paired runtimes.
 *
 * The runtime behind a Connect hostname is controlled by the user who paired it,
 * so nothing it returns may be buffered without a ceiling. The request deadline
 * stays the caller's job: the fetch signal also aborts a stalled body.
 */
import { readBoundedBody } from '../utils/plugins/connections/bounded-body';

/**
 * Per-endpoint ceilings, counted after decompression.
 * - health: a flat status object of a few hundred bytes.
 * - readiness: OR3 Intern doctor findings, normally a few kilobytes.
 * - chatRunners: each runner repeats its model catalog (`models` and
 *   `runtime.models`), so a large multi-provider catalog can reach about 1 MiB.
 * - capabilities: a few kilobytes of flags and endpoint paths. OR3 Intern's own
 *   verifier reads at most 512 KiB.
 */
export const CONNECT_PROBE_MAX_BYTES = {
    health: 64 * 1024,
    readiness: 512 * 1024,
    chatRunners: 4 * 1024 * 1024,
    capabilities: 512 * 1024,
} as const;

/** Parse at most `maxBytes` of JSON; throws like a failed probe otherwise. */
export async function readProbeJson(response: Response, maxBytes: number): Promise<unknown> {
    const body = await readBoundedBody(response, { maxBytes });
    if (!body.ok) throw new Error(body.message);
    return JSON.parse(body.text);
}

/** Release a body that will not be read. */
export async function discardProbeBody(response: Response): Promise<void> {
    try {
        await response.body?.cancel();
    } catch {
        // The body may already be unusable.
    }
}
