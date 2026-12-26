import { createHash, randomUUID } from 'node:crypto';
import { mkdir, lstat, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { locked } from './credential-store.mjs';
import { diffListing } from './listing.mjs';

export const problem = (code, message, fields) => Object.assign(new Error(message), { code, ...fields });
export const validId = id => typeof id === 'string' && /^sub_[a-zA-Z0-9_-]{1,96}$/.test(id);
const uploadId = id => typeof id === 'string' && /^upl_[a-zA-Z0-9_-]{1,96}$/.test(id);
const invalid = () => problem('invalid-response', 'The marketplace did not confirm the expected revision or upload.');
export const draftPath = id => {
    if (!validId(id)) throw problem('invalid-submission', 'Use the submission ID shown on your draft.');
    return '/api/v1/developer/submissions/' + id;
};
export const draftUrl = (origin, id) => origin + draftPath(id).slice(7);
const retryable = cause => !cause.code || cause.status >= 500 || ['ECONNRESET', 'ETIMEDOUT', 'network-error'].includes(cause.code);

async function retryOnce(operation) {
    try { return await operation(); }
    catch (cause) {
        if (!retryable(cause)) throw cause;
        return operation();
    }
}

// Keep only server-issued IDs and progress, separated by destination, account,
// immutable byte digests and revision intent. No tokens, source or listing text.
async function withTransfer(origin, account, candidate, revisedFromId, work) {
    const base = process.env.XDG_STATE_HOME || process.env.XDG_CONFIG_HOME || join(homedir(), '.local', 'state');
    if (!isAbsolute(base)) throw problem('unsafe-state', 'Use an absolute configuration directory.');
    const dir = join(base, 'or3-marketplace-transfers');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir);
    if (!info.isDirectory() || (process.platform !== 'win32' && ((info.mode & 0o077) || info.uid !== process.getuid()))) {
        throw problem('unsafe-state', 'Use a private, user-owned directory for marketplace transfer history.');
    }
    const key = createHash('sha256').update(JSON.stringify([
        origin, account, candidate.pluginId, candidate.version, candidate.archiveSha256,
        candidate.sourceArchiveSha256, candidate.source.revision, revisedFromId ?? null,
    ])).digest('hex');
    const path = join(dir, key + '.json');
    return locked(path + '.lock', async () => {
        let state = {};
        try {
            const stat = await lstat(path);
            if (!stat.isFile() || stat.size > 4096) throw invalid();
            state = JSON.parse(await readFile(path, 'utf8'));
            if (!state || Array.isArray(state) || typeof state !== 'object') throw invalid();
        } catch (cause) {
            if (cause.code !== 'ENOENT') throw problem('invalid-checkpoint', 'Cannot safely read the saved upload. Open your submissions before retrying.');
        }
        async function persist() {
            const temp = path + '.' + randomUUID();
            await writeFile(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
            await rename(temp, path);
        }
        return work(state, persist);
    }, 'upload');
}

async function transfer(kind, bytes, digest, api, state, persist) {
    const path = '/api/v1/developer/uploads';
    if (!state[kind]) {
        const reservation = await api.json('POST', path, { kind, bytes: bytes.length });
        if (!uploadId(reservation?.id)) throw invalid();
        state[kind] = { id: reservation.id };
        await persist();
    }
    const part = state[kind];
    if (!uploadId(part.id)) throw invalid();
    if (part.finalized === digest) return part.id;
    const url = path + '/' + part.id;
    try {
        if (!part.sent) {
            await retryOnce(() => api.put(url, bytes));
            part.sent = true;
            await persist();
        }
        const result = await retryOnce(() => api.json('POST', url + '/finalize'));
        if (result?.reservationId !== part.id || result.contentSha256 !== digest || result.contentBytes !== bytes.length) {
            throw problem('upload-mismatch', 'The server did not confirm the selected ' + kind + ' bytes. Check your files and retry.');
        }
        part.finalized = digest;
        await persist();
        return part.id;
    } catch (cause) {
        if (cause.code === 'upload-missing') {
            delete part.sent;
            await persist();
        } else if (cause.code === 'upload-mismatch' || cause.action === 'create-upload' || cause.status === 404) {
            delete state[kind];
            await persist();
        }
        throw cause;
    }
}

export async function getDraft(api, id) {
    const detail = await api.json('GET', draftPath(id));
    if (!detail || detail.id !== id || !Number.isSafeInteger(detail.listingRevision) ||
        detail.listingRevision < 0 || typeof detail.status !== 'string') throw invalid();
    return detail;
}

export async function createDraft({ api, origin, account, candidate, revisedFromId, progress }) {
    if (revisedFromId) draftPath(revisedFromId);
    return withTransfer(origin, account, candidate, revisedFromId, async (state, persist) => {
        const reused = Boolean(state.id);
        if (!state.id) {
            progress('Uploading the package…');
            const packageReservationId = await transfer('package', candidate.packageBytes, candidate.archiveSha256, api, state, persist);
            progress('Uploading the source archive…');
            const sourceReservationId = await transfer('source', candidate.sourceBytes, candidate.sourceArchiveSha256, api, state, persist);
            try {
                const draft = await retryOnce(() => api.json('POST', '/api/v1/developer/submissions',
                    { packageReservationId, sourceReservationId, revisedFromId }));
                if (!validId(draft?.id)) throw invalid();
                state.id = draft.id;
                await persist();
            } catch (cause) {
                if (['package-missing', 'source-missing', 'upload-missing', 'source-not-finalized', 'package-not-finalized'].includes(cause.code)) {
                    delete state.package;
                    delete state.source;
                    await persist();
                }
                throw cause;
            }
        }
        const id = state.id;
        const path = draftPath(id);
        try {
            let detail = await getDraft(api, id);
            if (detail.pluginId !== candidate.pluginId || detail.version !== candidate.version ||
                detail.uploads?.package?.contentSha256 !== candidate.archiveSha256 ||
                detail.uploads?.source?.contentSha256 !== candidate.sourceArchiveSha256) throw invalid();
            // Never replace a receipt or verification added by another client.
            if (detail.status === 'draft' && candidate.receipt && !detail.candidateReceipt) {
                await api.json('POST', path + '/receipt', {
                    receipt: candidate.receipt, expectedListingRevision: detail.listingRevision,
                });
                detail = await getDraft(api, id);
                if (detail.candidateReceipt?.status !== 'matching') throw problem('receipt-mismatch', 'Check the receipt on the saved draft.');
            }
            return { detail, reused: reused || detail.listingRevision !== (candidate.receipt ? 1 : 0) };
        } catch (cause) {
            if (cause.status === 404 && cause.code === 'submission-not-found') {
                delete state.id;
                await persist();
                throw problem('draft-missing', 'The previous draft is no longer available. Check the account and retry with the same files.');
            }
            throw Object.assign(cause, { draftId: id, draftUrl: draftUrl(origin, id) });
        }
    });
}

// Never turn an old listing file into an unconditional last-write-wins edit.
// A fresh draft can receive its initial listing. Existing drafts require the
// reviewed revision before an edit can replace previously saved values.
export async function editListing({ api, detail, listing, expectedRevision, initial, ask }) {
    const patch = diffListing(listing, detail);
    if (!Object.keys(patch).length) return detail;
    if (detail.status !== 'draft') throw problem('submission-frozen', 'Create a revision to change these details.');
    if (!initial && expectedRevision === undefined && detail.listingRevision > 0) {
        const keys = [...Object.keys(patch).filter(key => key !== 'listing'), ...Object.keys(patch.listing ?? {})];
        if (!ask || !/^y(es)?$/i.test((await ask('Change ' + keys.join(', ') + ' on saved listing revision ' +
            detail.listingRevision + '? [y/N] ')).trim())) {
            throw problem('revision-required', 'Review the saved listing and supply --revision ' + detail.listingRevision + ' to update it.',
                { listingRevision: detail.listingRevision, nextCommand: 'or3-marketplace status ' + detail.id });
        }
    }
    if (expectedRevision !== undefined && expectedRevision !== detail.listingRevision) {
        throw problem('draft-changed', 'A newer listing was saved. Review the draft before changing it.',
            { listingRevision: detail.listingRevision, nextCommand: 'or3-marketplace status ' + detail.id });
    }
    await api.json('PATCH', draftPath(detail.id), { ...patch, expectedListingRevision: detail.listingRevision });
    return getDraft(api, detail.id);
}

export function submissionResult(detail, origin, profile) {
    const blockers = (detail.checklist ?? []).filter(item => item.severity === 'blocker' && !item.satisfied)
        .map(item => ({ code: item.id, message: item.detail || item.label }));
    const rebuild = blockers.some(item => !['costs-declared', 'support-privacy', 'category-chosen'].includes(item.code));
    let [actor, nextAction] = ({
        draft: ['developer', rebuild ? 'rebuild-package' : blockers.length ? 'edit-listing' :
            !profile.submissionEnabled ? (profile.access === 'pending' ? 'await-access' : 'request-access') : 'confirm-in-browser'],
        uploaded: ['marketplace', 'await-validation'], validating: ['marketplace', 'await-validation'],
        in_review: ['reviewer', 'await-review'], approved: ['operator', 'await-publication'],
        changes_requested: ['developer', 'respond-to-reviewer'], rejected: ['developer', 'review-decision'],
        published: ['developer', 'view-release'],
    })[detail.status] ?? ['marketplace', 'view-submission'];
    if (detail.expiredAt) [actor, nextAction] = ['developer', 'recover-listing'];
    if (nextAction === 'await-access') actor = 'operator';
    return {
        id: detail.id, pluginId: detail.pluginId, version: detail.version, revision: detail.revision,
        listingRevision: detail.listingRevision, status: detail.expiredAt ? 'expired' : detail.status,
        actor, nextAction, blockers, url: draftUrl(origin, detail.id), updatedAt: detail.updatedAt,
        findings: (detail.findings ?? []).map(({ rule, severity, location, explanation, suggestedFix, status }) =>
            ({ rule, severity, location, explanation, suggestedFix, status })),
    };
}
