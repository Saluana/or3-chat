import type { ErrorMetadata } from '../errors';
export type FileTransferDirection = 'upload' | 'download';

export type FileTransferState =
    | 'queued'
    | 'running'
    | 'pending_upload'
    | 'remote_missing'
    | 'paused'
    | 'failed'
    | 'done';

export type RecoverableFileTransferState = 'pending_upload' | 'remote_missing';

export interface FileTransfer {
    id: string;
    hash: string;
    workspace_id: string;
    /** Never infer a legacy transfer's owner from the current session. */
    account_id?: string;
    direction: FileTransferDirection;
    bytes_total: number;
    bytes_done: number;
    state: FileTransferState;
    attempts: number;
    /** Local retry progression for temporary failures; does not consume attempts. */
    consecutive_deferrals?: number;
    last_attempt_at?: number;
    lease_owner?: string;
    /** Unique claim generation; an old worker cannot settle a replacement lease. */
    lease_token?: string;
    lease_expires_at?: number;
    retry_at?: number;
    last_error?: string;
    last_error_details?: ErrorMetadata;
    created_at: number;
    updated_at: number;
}
