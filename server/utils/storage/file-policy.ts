import type { H3Event } from 'h3';
import { getWorkspaceSettingsStore } from '../../admin/stores/registry';
import { DEFAULT_FILE_POLICY, FILE_POLICY_KEY, FilePolicySchema } from '~~/shared/storage/file-policy';
import { useRuntimeConfig } from '#imports';

function defaultUploadLimit(config: { or3?: { limits?: { maxCloudFileSizeBytes?: number | string } } }) {
    return Math.min(1024 ** 3, Number(config.or3?.limits?.maxCloudFileSizeBytes ?? DEFAULT_FILE_POLICY.maxUploadBytes));
}

export async function readFilePolicy(event: H3Event, workspaceId: string) {
    const raw = await getWorkspaceSettingsStore(event).get(workspaceId, FILE_POLICY_KEY);
    return raw === null ? FilePolicySchema.parse({ ...DEFAULT_FILE_POLICY,
        maxUploadBytes: defaultUploadLimit(useRuntimeConfig(event).public),
    }) : FilePolicySchema.parse(JSON.parse(raw));
}
