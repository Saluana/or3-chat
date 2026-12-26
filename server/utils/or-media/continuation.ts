import { createHash, createHmac } from 'node:crypto';
import { videoUrl } from '~~/shared/or-media/provider';

// A cache miss always falls back to the verified inline MP4 BEFORE submission.
// No client-provided job ID, workspace metadata or chat text is trusted here.
const jobs = new Map<string, { id: string; expires: number }>();
export const videoHash = (bytes: Uint8Array) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

export function videoHistory(credential: string, user: string, workspace: string, base: string, model: string) {
    const enabled = !!credential && !!user && !!workspace && model === 'google/gemini-omni-1.2-flash';
    const key = (hash: string) => createHmac('sha256', credential)
        .update(JSON.stringify(['video-continuation', user, workspace, base, model, hash])).digest('hex');
    return {
        remember(poll: string, bytes: Uint8Array, expires: number) {
            if (!enabled || expires <= Date.now()) return;
            let url: URL;
            try {
                url = new URL(videoUrl(poll, base));
                if (url.origin !== new URL(base).origin) return;
            } catch { return; }
            const id = url.pathname.split('/').pop()!;
            const slot = key(videoHash(bytes));
            jobs.delete(slot);
            if (jobs.size >= 1024) jobs.delete(jobs.keys().next().value!);
            jobs.set(slot, { id, expires });
        },
        lookup(hash: string) {
            if (!enabled) return;
            const slot = key(hash);
            const entry = jobs.get(slot);
            if (entry && entry.expires > Date.now()) return entry.id;
            jobs.delete(slot);
        },
    };
}

export function continueVideo(body: Record<string, unknown>, verifiedId: string | undefined) {
    if (!verifiedId || body.task !== 'extend') return body;
    const { input_references: _source, ...rest } = body;
    return { ...rest, previous_job_id: verifiedId };
}
