import type { PluginResult } from './results';

/** Metadata only. IDs identify visible captured files in this workspace. */
export interface PortableAudioCaptureMetadata {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly size: number;
    readonly createdAt: number;
    readonly durationMs: number;
}

export interface PortableCaptureQuery {
    readonly id?: string;
    /** Newest first. Defaults to 20. */
    readonly limit?: number;
}

export interface PortableMediaClient {
    listCaptures(query?: PortableCaptureQuery): Promise<PluginResult<readonly PortableAudioCaptureMetadata[]>>;
}

/** Shared by the author test host and the host-side RPC boundary. */
export function parsePortableCaptureQuery(value: Readonly<Record<string, unknown>>): PortableCaptureQuery {
    const { id, limit } = value;
    if (Object.keys(value).some(key => key !== 'id' && key !== 'limit')
        || (id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 150))
        || (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 20))) {
        throw Object.assign(new Error('Use a saved capture ID or a limit from 1 to 20.'), { rpcCode: 'invalid-input' });
    }
    return { ...(id === undefined ? {} : { id }), ...(limit === undefined ? {} : { limit }) };
}
