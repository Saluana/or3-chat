/**
 * @module server/storage/gateway/types.ts
 *
 * Purpose:
 * Defines the server-side adapter interface for storage backends. This decouples
 * SSR storage endpoints from specific backend implementations (Convex, S3, LocalFS, etc.).
 *
 * Architecture:
 * - Core storage endpoints handle auth, validation, rate limiting
 * - Adapters handle backend-specific logic (presigned URLs, uploads, commits)
 * - Client storage provider always uses gateway mode (no SDK required)
 *
 * Example Flow:
 * 1. Client needs to upload file, requests presigned upload URL
 * 2. POST /api/storage/presign-upload receives request
 * 3. Endpoint resolves session, checks can('workspace.write')
 * 4. Endpoint gets active StorageGatewayAdapter from config
 * 5. Adapter generates presigned URL (S3 style, or internal endpoint + token)
 * 6. Endpoint returns presigned URL to client
 * 7. Client uploads directly to URL
 * 8. Client optionally calls commit endpoint to finalize
 */
import type { H3Event } from 'h3';
import type { ExternalStorageGenerationCoordinatorV1 } from './generation-lifecycle';

export interface StorageReclamationProgress {
    examined: number; completed: number; blocked: number; pending: number;
    complete: boolean; nextCursor: string | null;
}

/**
 * Purpose:
 * Request to presign an upload URL.
 *
 * Fields:
 * - `workspaceId`: Workspace isolation scope
 * - `hash`: Content-addressable hash (e.g., SHA-256)
 * - `mimeType`: File MIME type
 * - `sizeBytes`: File size for validation
 */
export interface PresignUploadRequest {
    workspaceId: string;
    hash: string;
    mimeType: string;
    sizeBytes: number;
    /** Optional client-requested TTL (ms). Provider must clamp/bound. */
    expiresInMs?: number;
    /** Optional disposition hint (e.g. inline/attachment). Provider may honor. */
    disposition?: string;
    /** A restore must reuse this exact verified generation, never allocate a successor. */
    expectedStorageId?: string;
    /** Optional hard workspace quota. Providers with reservation support enforce this atomically. */
    workspaceQuotaBytes?: number;
}

/**
 * Purpose:
 * Response from presign upload request.
 *
 * Fields:
 * - `url`: Presigned URL or internal upload endpoint
 * - `expiresAt`: Unix timestamp when URL expires
 * - `headers`: Optional headers to include in upload request
 * - `method`: HTTP method (default: POST)
 * - `storageId`: Optional backend-specific storage identifier
 */
export interface PresignUploadResponse {
    /** A verified reuse has no upload credentials. Skip both PUT and commit. */
    reused?: true;
    url: string;
    expiresAt?: number;
    headers?: Record<string, string>;
    method?: string;
    storageId?: string;
    /** Persisted, expiring, one-time upload authorization. */
    intentId?: string;
}

/**
 * Purpose:
 * Request to presign a download URL.
 *
 * Fields:
 * - `workspaceId`: Workspace isolation scope
 * - `hash`: Content-addressable hash
 * - `storageId`: Optional backend-specific identifier (from upload response)
 */
export interface PresignDownloadRequest {
    /** Request a fresh checksum of actual committed content, never metadata alone. */
    verifyContent?: boolean;
    workspaceId: string;
    hash: string;
    storageId?: string;
    /** Optional MIME type so gateway downloads can set Content-Type. */
    mimeType?: string;
    /** Optional client-requested TTL (ms). Provider must clamp/bound. */
    expiresInMs?: number;
    /** Canonical server-selected disposition. Providers must honor this policy. */
    disposition?: string;
    /** Canonical sanitized filename for Content-Disposition. */
    filename?: string;
}

/**
 * Purpose:
 * Response from presign download request.
 *
 * Fields:
 * - `url`: Presigned URL or internal download endpoint
 * - `expiresAt`: Unix timestamp when URL expires
 * - `headers`: Optional headers to include in download request
 * - `method`: HTTP method (default: GET)
 * - `storageId`: Optional backend-specific storage identifier
 */
export interface PresignDownloadResponse {
    verifiedContent?: { hash: string; sizeBytes: number };
    url: string;
    expiresAt?: number;
    headers?: Record<string, string>;
    method?: string;
    storageId?: string;
}

/** Request to delete one workspace-scoped object. */
export interface DeleteObjectRequest {
    workspaceId: string;
    hash: string;
    storageId?: string;
}

/**
 * Purpose:
 * Server-side storage gateway adapter interface.
 *
 * Responsibilities:
 * - Generate presigned upload/download URLs or internal endpoints
 * - Handle backend-specific authentication and authorization
 * - Optionally handle commit/finalization logic
 * - Optionally implement GC for orphaned files
 *
 * Constraints:
 * - Must respect workspace isolation
 * - Should use short-lived presigned URLs (< 1 hour)
 * - Must ensure uploaded files are not publicly accessible
 */
/** Private objects for host-managed media. Read and removal IDs come from trusted server records. */
export interface TemplateMediaStorage {
    put(bytes: Uint8Array, mimeType: string): Promise<string>;
    read(id: string): Promise<Uint8Array>;
    remove(id: string): Promise<void>;
}

export interface StorageGatewayAdapter {
    templateMedia?: TemplateMediaStorage;
    id: string;
    /** Presign must atomically reserve retained + active bytes before returning
     * any upload authority. Logical deletion/receipt expiry cannot release bytes.
     */
    atomicUploadQuota?: 'retained-v1';
    /** Opt-in external immutable-generation pairing. Never set solely because
     * canonical queries or native-provider deletion coordination are present. */
    externalStorageGenerations?: { version: 1; syncProviderId: string;
        /** Separate cursor for interrupted uploads. A cleanup selection never implicitly widens its scope. */
        recoverUploads?: (input: { workspaceId: string; retentionSeconds: number; limit: number; cursor?: string }, coordinator: ExternalStorageGenerationCoordinatorV1) => Promise<StorageReclamationProgress>;
        /** Only a qualified pair may expose this destructive operation. It must
         * recheck canonical eligibility and remove only the specified IDs. */
        reclaimBatch?: (input: { workspaceId: string; retentionSeconds: number; limit: number; cursor?: string; generationIds: string[] }, coordinator: ExternalStorageGenerationCoordinatorV1) => Promise<StorageReclamationProgress>;
    };
    /** Canonical backend owns an atomic deletion barrier honored by writes/restores.
     * Query-only liveness checks do not qualify. The barrier can be released only
     * after a verified re-upload; host dispatch also binds it to the sync backend.
     */
    deletionCoordination?: { version: 1; syncProviderId: string };

    /**
     * Generate presigned upload URL.
     *
     * Behavior:
     * - Returns S3-style presigned URL, or internal upload endpoint with token
     * - URL should be short-lived (typically 5-60 minutes)
     * - May return storageId for tracking upload lifecycle
     *
     * @param event - Nitro request event (contains session)
     * @param input - Upload request with workspace, hash, mime type, size
     * @returns Presigned upload response with URL and metadata
     */
    presignUpload(
        event: H3Event,
        input: PresignUploadRequest
    ): Promise<PresignUploadResponse>;

    /**
     * Generate presigned download URL.
     *
     * Behavior:
     * - Returns S3-style presigned URL, or internal download endpoint with token
     * - URL should be short-lived (typically 5-60 minutes)
     * - Verifies file exists and user has access
     *
     * @param event - Nitro request event (contains session)
     * @param input - Download request with workspace, hash, optional storageId
     * @returns Presigned download response with URL and metadata
     */
    presignDownload(
        event: H3Event,
        input: PresignDownloadRequest
    ): Promise<PresignDownloadResponse>;

    /** Server-only archive read of the exact committed snapshot original,
     * including retained Trash. Recheck current membership and object identity
     * before returning bytes. Never publish native URLs or modify/delete data.
     * Providers whose ordinary downloads already include retained originals
     * can continue using presignDownload for backups. Forward the host signal
     * to the upstream fetch. It covers connection, read stalls and disconnects.
     */
    readBackupFile?(
        event: H3Event,
        input: { workspaceId: string; hash: string; storageId: string; signal?: AbortSignal }
    ): Promise<Response>;

    /** Server-only read of one live, committed original for chat. The provider
     * must enforce current workspace access and the exact storage identity. */
    readChatAttachment?(
        event: H3Event,
        input: { workspaceId: string; hash: string; storageId: string }
    ): Promise<Response>;

    /**
     * Optional: Commit/finalize an upload.
     *
     * Behavior:
     * - Records file metadata in database
     * - Transitions file from "pending" to "committed" state
     * - May be no-op for backends that don't need explicit commit
     *
     * @param event - Nitro request event (contains session)
     * @param input - Commit request (backend-specific structure)
     */
    commit?(event: H3Event, input: unknown): Promise<void>;

    /**
     * Optional: Delete one object and any provider-owned commit metadata.
     *
     * Implementations must derive and validate the provider key from
     * `workspaceId` and `hash`; an untrusted `storageId` must never select an
     * object outside that scope. Deleting an already-absent object succeeds.
     */
    deleteObject?(event: H3Event, input: DeleteObjectRequest): Promise<void>;

    /**
     * Optional: Garbage collect orphaned files.
     *
     * Behavior:
     * - Deletes files not referenced by any records
     * - May use reference counting or mark-and-sweep
     * - Backend-specific implementation
     *
     * @param event - Nitro request event (contains session)
     * @param input - GC request (backend-specific structure)
     */
    gc?(event: H3Event, input: unknown): Promise<unknown>;
}
