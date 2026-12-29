import type { H3Event } from 'h3';
import { getWorkspaceSettingsStore } from '../../admin/stores/registry';
import { DEFAULT_FILE_POLICY, FILE_POLICY_KEY, FilePolicySchema } from '~~/shared/storage/file-policy';
import { useRuntimeConfig } from '#imports';

function defaultUploadLimit(config: { or3?: { limits?: { maxCloudFileSizeBytes?: number | string } } }) {
    const parsed = Number(config.or3?.limits?.maxCloudFileSizeBytes);
    const limit = Number.isFinite(parsed) && Math.floor(parsed) >= 1
        ? Math.floor(parsed)
        : DEFAULT_FILE_POLICY.maxUploadBytes;
    return Math.min(1024 ** 3, limit);
}

export async function readFilePolicy(event: H3Event, workspaceId: string) {
    const raw = await getWorkspaceSettingsStore(event).get(workspaceId, FILE_POLICY_KEY);
    return raw === null ? FilePolicySchema.parse({ ...DEFAULT_FILE_POLICY,
        maxUploadBytes: defaultUploadLimit(useRuntimeConfig(event).public),
    }) : FilePolicySchema.parse(JSON.parse(raw));
}
