#!/usr/bin/env -S bun --no-env-file
import { realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const api = () => import('../../packages/marketplace-cli/src/api.mjs');
const apiJson = async (...args) => (await api()).apiJson(...args);

// Compatibility for existing browser journey tests. A browser can confirm
// a review after MFA. The standalone terminal program has no submit action.
export function createMarketplaceRequest(headers = {}) {
    const request = api().then(mod => mod.createMarketplaceRequest(headers));
    return {
        fetch: async (...args) => (await request).fetch(...args),
        put: async (...args) => (await request).put(...args),
        dispose: async () => (await request).dispose(),
    };
}

async function uploadOne(request, origin, kind, path) {
    const size = (await stat(path)).size;
    if (size < 1 || size > MAX_ARCHIVE_BYTES) throw new Error(`${kind} archive must be between 1 byte and 32 MiB`);
    const reservation = await apiJson(request, origin, 'POST', '/api/v1/developer/uploads', { kind, bytes: size });
    if (typeof reservation?.id !== 'string') throw new Error(`Marketplace did not reserve the ${kind} upload`);
    const upload = await request.put(`${origin}/api/v1/developer/uploads/${encodeURIComponent(reservation.id)}`, {
        headers: { origin, 'content-type': 'application/octet-stream' },
        data: await readFile(path),
        timeout: 120_000,
    });
    if (!upload.ok()) {
        const raw = await upload.text();
        let message;
        try {
            const data = JSON.parse(raw);
            message = (data?.data?.error ?? data?.error)?.message ?? data?.message;
        } catch { /* use status */ }
        throw new Error(message ?? `${kind} upload failed (${upload.status()})`);
    }
    const finalized = await apiJson(request, origin, 'POST',
        `/api/v1/developer/uploads/${encodeURIComponent(reservation.id)}/finalize`);
    if (typeof finalized?.reservationId !== 'string') throw new Error(`${kind} upload was not finalized`);
    return finalized.reservationId;
}

function changedDraft() {
    return Object.assign(new Error('The draft changed elsewhere. Review the saved draft before continuing.'),
        { code: 'draft-changed', action: 'refresh-submission' });
}

// These compatibility helpers only create fresh drafts. A GET must never
// turn a newer edit from another client into approval for our own write.
async function finishDraft({ request, origin, id, listing, submit, expectedListingRevision }) {
    const path = `/api/v1/developer/submissions/${encodeURIComponent(id)}`;
    let detail = await apiJson(request, origin, 'GET', path);
    if (detail.status === 'uploaded') {
        return { id, status: 'uploaded', blockers: [], url: `${origin}/developer/submissions/${encodeURIComponent(id)}` };
    }
    if (detail.listingRevision !== expectedListingRevision) throw changedDraft();
    if (listing) {
        const { name, summary, ...metadata } = listing;
        const saved = await apiJson(request, origin, 'PATCH', path, {
            expectedListingRevision,
            ...(name === undefined ? {} : { name }),
            ...(summary === undefined ? {} : { summary }),
            listing: metadata,
        });
        if (saved?.listingRevision !== expectedListingRevision + 1) throw changedDraft();
        expectedListingRevision = saved.listingRevision;
    }
    detail = await apiJson(request, origin, 'GET', path);
    if (detail.listingRevision !== expectedListingRevision) throw changedDraft();
    const blockers = (detail.checklist ?? [])
        .filter((item) => item.severity === 'blocker' && !item.satisfied)
        .map((item) => item.detail || item.label);
    if (!submit || !detail.submittable || blockers.length) {
        return { id, status: detail.status, blockers, url: `${origin}/developer/submissions/${encodeURIComponent(id)}` };
    }
    const submitted = await apiJson(request, origin, 'POST', `${path}/submit`, { expectedListingRevision });
    if (submitted?.status !== 'uploaded') throw new Error('Marketplace did not confirm submission for review');
    return { id, status: submitted.status, blockers: [], url: `${origin}/developer/submissions/${encodeURIComponent(id)}` };
}

/** Upload the three immutable candidate files through an authenticated API request. */
export async function submitCandidate({ request, origin, candidateDirectory, listing, submit = true }) {
    const directory = resolve(candidateDirectory);
    const packageReservationId = await uploadOne(request, origin, 'package', join(directory, 'package.zip'));
    const sourceReservationId = await uploadOne(request, origin, 'source', join(directory, 'source.zip'));
    const draft = await apiJson(request, origin, 'POST', '/api/v1/developer/submissions', {
        packageReservationId, sourceReservationId,
    });
    if (typeof draft?.id !== 'string') throw new Error('Marketplace did not return a draft ID');
    const id = draft.id;
    try {
        const receipt = JSON.parse(await readFile(join(directory, 'receipt.json'), 'utf8'));
        await apiJson(request, origin, 'POST', `/api/v1/developer/submissions/${encodeURIComponent(id)}/receipt`,
            { receipt, expectedListingRevision: 0 });
        return await finishDraft({ request, origin, id, listing, submit, expectedListingRevision: 1 });
    } catch (error) {
        error.draftUrl = `${origin}/developer/submissions/${encodeURIComponent(id)}`;
        error.draftId = id;
        throw error;
    }
}

/** Upload a trusted-host package and its source without claiming portable candidate qualification. */
export async function submitTrustedArchive({ request, origin, packagePath, sourcePath, listing }) {
    const packageReservationId = await uploadOne(request, origin, 'package', resolve(packagePath));
    const sourceReservationId = await uploadOne(request, origin, 'source', resolve(sourcePath));
    const draft = await apiJson(request, origin, 'POST', '/api/v1/developer/submissions', {
        packageReservationId, sourceReservationId,
    });
    if (typeof draft?.id !== 'string') throw new Error('Marketplace did not return a draft ID');
    try {
        return await finishDraft({ request, origin, id: draft.id, listing, submit: false, expectedListingRevision: 0 });
    } catch (error) {
        error.draftUrl = `${origin}/developer/submissions/${encodeURIComponent(draft.id)}`;
        error.draftId = draft.id;
        throw error;
    }
}


if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
    const entry = new URL('../../packages/marketplace-cli/src/index.mjs', import.meta.url);
    if ((process.argv.includes('--help') || process.argv.includes('-h')) && !await Bun.file(entry).exists()) {
        console.log('or3-marketplace login | check . | apply . | status <id> | logout\nInstall the or3-marketplace CLI package to use these commands.');
    } else {
        const { main } = await import(entry.href);
        await main(process.argv.slice(2));
    }
}
