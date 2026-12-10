import type { WorkspaceHomeLayout } from './schema';

export const workspaceHomeMaxArtworkBytes = 1024 * 1024;
export const workspaceHomeMaxArtworkUploads = 6;

export interface WorkspaceHomeSettings {
    revision: number;
    layout: WorkspaceHomeLayout | null;
    canEdit: boolean;
    canUploadArtwork: boolean;
    readFailed?: true;
}
