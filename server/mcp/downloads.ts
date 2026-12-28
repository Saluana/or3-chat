import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { fileSize, type CloudAttachment } from '../../shared/mcp/attachments';
import type { CloudTurn } from '../../shared/mcp/cloud-agents';
import type { recordCipher } from './adapter';
import { unpackQuestion } from './attachments';
import { replaceIssuer, type Grant, type InboxStore } from './store';

export type DownloadApp = { store: InboxStore; cipher: ReturnType<typeof recordCipher>; origin: string };
type Ticket = { grantId: string; binding: string; attachmentId: string; expires: number; token: string };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const current = 'AttachmentCurrent';
const ticket = 'AttachmentDownload';
const resume = 'AttachmentResume';
const lifetime = 24 * 60 * 60 * 1000;
const idPattern = /^([\w-]{1,128})\.([\w-]{1,128})\.(\d)$/;
export const attachmentRequest = z.strictObject({ attachmentId: z.string().regex(idPattern) });
export const downloadInfo = z.strictObject({
    attachmentId: attachmentRequest.shape.attachmentId, name: z.string(), mimeType: z.string(),
    sizeBytes: z.number().int().positive(), downloadUrl: z.url(), expiresAt: z.iso.datetime(),
});

async function resolveFile(store: InboxStore, grant: Grant, attachmentId: string) {
    const match = idPattern.exec(attachmentId);
    const turn = match && await store.status(grant.id, match[1]!);
    if (!turn || turn.requestId !== match[2] || turn.reply?.late || !['fetched', 'replied'].includes(turn.state)) throw Error('Unavailable');
    const file = unpackQuestion(turn.text).files?.[Number(match[3])];
    if (!file) throw Error('Unavailable');
    return file;
}

const slot = (grant: Grant, id: string) => digest(JSON.stringify([grant.id, grant.binding, id]));
async function describe(app: DownloadApp, grant: Grant, attachmentId: string, file: CloudAttachment, renew: boolean) {
    if (!grant.binding || grant.status !== 'active' || grant.expires <= Date.now()) throw Error('Unavailable');
    const { store, cipher } = app;
    const key = slot(grant, attachmentId);
    const info = { name: file.name, mimeType: file.mimeType, sizeBytes: fileSize(file), attachmentId };
    const previous = await store.findIssuer(current, key);
    let active = previous && cipher.open(current + key, previous.payload) as Ticket;
    // Older plugins cache the original tools. An authenticated reread of the
    // pending message also requests replacements for already claimed files.
    if (active && (renew || (await store.findIssuer(ticket, digest(active.token)))?.consumed !== null)) {
        active = undefined;
    }
    if (!active) {
        const expires = Math.min(grant.expires, Date.now() + lifetime);
        active = { grantId: grant.id, binding: grant.binding, attachmentId, expires, token: randomBytes(32).toString('base64url') };
        // A stable pointer makes inbox reads repeatable. Each renewal gets a separate
        // claim row so a racing request can never consume the replacement ticket.
        const id = digest(active.token);
        const fields = { uid: null, binding: grant.binding, owner: grant.owner, expires };
        await store.saveIssuer({ ...fields, kind: ticket, id, payload: cipher.seal(ticket + id, active) });
        const won = await replaceIssuer(store, previous?.payload ?? null,
            { ...fields, kind: current, id: key, payload: cipher.seal(current + key, active) });
        if (!won) {
            await store.removeIssuer(ticket, id);
            const winner = await store.findIssuer(current, key);
            if (!winner) throw Error('Unavailable');
            active = cipher.open(current + key, winner.payload) as Ticket;
        } else if (previous) {
            const old = cipher.open(current + key, previous.payload) as Ticket;
            await store.removeIssuer(ticket, digest(old.token));
        }
    }
    return { ...info, downloadUrl: app.origin + '/api/mcp/attachments/' + active.token,
        expiresAt: new Date(active.expires).toISOString() };
}

export function describeFile(app: DownloadApp, grant: Grant, turn: CloudTurn, file: CloudAttachment, index: number) {
    return describe(app, grant, [turn.clientId, turn.requestId, index].join('.'), file, false);
}

export async function renewFile(app: DownloadApp, grant: Grant, attachmentId: string) {
    return describe(app, grant, attachmentId, await resolveFile(app.store, grant, attachmentId), true);
}

export async function openDownload(app: DownloadApp, token: string,
    authorize: (id: string) => Promise<{ grant: Grant; store: InboxStore }>) {
    const { store, cipher } = app;
    const id = digest(token);
    const row = await store.findIssuer(ticket, id);
    if (!row) throw Error('Unavailable');
    const value = cipher.open(ticket + id, row.payload) as Ticket;
    const access = await authorize(value.grantId);
    const { grant } = access;
    if (access.store !== store || grant.binding !== value.binding || grant.status !== 'active' ||
        grant.id !== value.grantId || value.expires <= Date.now()) throw Error('Unavailable');
    const key = slot(grant, value.attachmentId);
    const pointer = await store.findIssuer(current, key);
    if (!pointer || (cipher.open(current + key, pointer.payload) as Ticket).token !== token) throw Error('Unavailable');
    const file = await resolveFile(store, grant, value.attachmentId);
    const bytes = Buffer.from(file.data, file.mimeType === 'text/plain' ? 'utf8' : 'base64');
    return {
        grant, file, bytes, used: row.consumed !== null,
        async claim() {
            await store.consumeIssuer(ticket, id);
        },
        async interrupted(etag: string) {
            if (!(await store.findIssuer(ticket, id))?.consumed) return;
            await store.saveIssuer({ kind: resume, id, uid: null, binding: grant.binding, owner: grant.owner,
                expires: Math.min(value.expires, Date.now() + 60_000), payload: cipher.seal(resume + id, etag) });
        },
        async resume(etag: string | undefined) {
            const pending = await store.findIssuer(resume, id);
            if (!pending || !etag || etag !== cipher.open(resume + id, pending.payload)) throw Error('Unavailable');
            await store.consumeIssuer(resume, id);
        },
    };
}
