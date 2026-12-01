import { policyNumber } from '../../../shared/config/operator-policy';
import { getMaxFileBytes } from '~/components/chat/file-upload-utils';
import {
    classifyFileKind,
    isSupportedRasterMimeType,
} from '~~/shared/files/file-kind';

export const MAX_DOCUMENT_AI_ATTACHMENTS = policyNumber('documents.ai.maxAttachments', 4);

export interface DocumentAiAttachment {
    name: string;
    mime: string;
    kind: 'image' | 'pdf';
    dataUrl: string;
}

const DATA_URL_PATTERN = /^data:([^;,]+)?((?:;[^;,=]+)*),([\s\S]*)$/iu;

function approxDataUrlBytes(dataUrl: string): number {
    const match = DATA_URL_PATTERN.exec(dataUrl);
    if (!match) return -1;
    const payload = match[3] ?? '';
    const isBase64 = (match[2] ?? '').toLowerCase().split(';').includes('base64');
    if (!payload) return 0;
    if (!isBase64) return payload.length;
    // Padding represents no bytes and must not count against the limit.
    const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
    return Math.floor((payload.length * 3) / 4) - padding;
}

/**
 * Re-validate Document AI attachments at submit time.
 * Panel checks are not trusted — clients can forge mime/kind/dataUrl.
 */
export function validateDocumentAiAttachment(
    attachment: { name: string; kind?: string; mime?: string; dataUrl?: string },
    maxBytes: number = getMaxFileBytes(),
): void {
    if (attachment.kind !== 'image' && attachment.kind !== 'pdf') {
        throw new Error('Unsupported attachment kind.');
    }
    const mime = String(attachment.mime ?? '').trim().toLowerCase();
    const classifiedKind = classifyFileKind(mime);
    const classified = classifiedKind === 'file' ? null : classifiedKind;
    if (classified !== attachment.kind) {
        throw new Error(`Attachment “${attachment.name}” mime type does not match its kind.`);
    }

    const match = DATA_URL_PATTERN.exec(attachment.dataUrl ?? '');
    if (!match) {
        throw new Error(`Attachment “${attachment.name}” must use a data: URL.`);
    }
    const dataMime = String(match[1] ?? '').trim().toLowerCase();
    if (attachment.kind === 'image') {
        if (!isSupportedRasterMimeType(dataMime)) {
            throw new Error(`Attachment “${attachment.name}” is not an image data URL.`);
        }
    } else if (dataMime !== 'application/pdf') {
        throw new Error(`Attachment “${attachment.name}” is not a PDF data URL.`);
    }

    // Prefer the payload mime when present; reject mismatched declared mime.
    if (dataMime !== mime) {
        throw new Error(`Attachment “${attachment.name}” mime does not match its data URL.`);
    }

    const bytes = approxDataUrlBytes(attachment.dataUrl ?? '');
    if (bytes <= 0) {
        throw new Error(`Attachment “${attachment.name}” is empty.`);
    }
    if (bytes > maxBytes) {
        throw new Error(
            `Attachment “${attachment.name}” is too large (max ${Math.round(maxBytes / 1024 / 1024)}MB).`,
        );
    }
}

export function validateDocumentAiAttachments(
    attachments: readonly DocumentAiAttachment[],
    maxBytes: number = getMaxFileBytes(),
): DocumentAiAttachment[] {
    if (attachments.length > MAX_DOCUMENT_AI_ATTACHMENTS) {
        throw new Error(`Add up to ${MAX_DOCUMENT_AI_ATTACHMENTS} files.`);
    }
    for (const attachment of attachments) {
        validateDocumentAiAttachment(attachment, maxBytes);
    }
    return [...attachments];
}
