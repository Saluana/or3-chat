import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export function parseEnv(source) {
    const values = {};
    for (const rawLine of source.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const separator = line.indexOf('=');
        if (separator < 1) continue;
        const key = line.slice(0, separator).trim();
        let value = line.slice(separator + 1).trim();
        if (value.startsWith("'") && value.endsWith("'")) {
            value = value.slice(1, -1).replaceAll(/\\([\\'])/g, '$1');
        } else if (value.startsWith('"') && value.endsWith('"')) {
            value = value.slice(1, -1);
        }
        values[key] = value;
    }
    return values;
}

export async function deploymentCredentials() {
    const env = parseEnv(await readFile(resolve('.env'), 'utf8'));
    const handoff = parseEnv(await readFile(resolve('.or3-initial-credentials'), 'utf8'));
    return {
        ownerEmail: env.OR3_MANAGED_OWNER_EMAIL || handoff.OR3_BASIC_AUTH_BOOTSTRAP_EMAIL,
        ownerPassword: handoff.OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD,
        adminUsername: env.OR3_ADMIN_USERNAME || handoff.OR3_ADMIN_USERNAME,
        adminPassword: handoff.OR3_ADMIN_PASSWORD,
    };
}

// Both browser and HTTP qualification write a real managed filesystem object
// and push its canonical metadata through the normal sync endpoint.
export function storageProbe(workspaceId, hash, sizeBytes, name) {
    return {
        presign: { workspace_id: workspaceId, hash, mime_type: 'image/png', size_bytes: sizeBytes, disposition: 'inline' },
        commit({ storageId, intentId }) {
            return {
                workspace_id: workspaceId, hash, storage_id: storageId, intent_id: intentId, storage_provider_id: 'fs',
                mime_type: 'image/png', size_bytes: sizeBytes, name, kind: 'image',
            };
        },
        metadata(storageId, historyIncarnation) {
            const now = Date.now();
            const opId = randomUUID();
            return {
                scope: { workspaceId }, historyIncarnation, historyIncarnationCapability: 'incarnation-v1',
                ops: [{
                    id: `release-smoke-${opId}`, tableName: 'file_meta', operation: 'put', pk: hash,
                    payload: {
                        hash, kind: 'image', mime_type: 'image/png', size_bytes: sizeBytes, storage_id: storageId,
                        name, deleted: false, created_at: now, updated_at: now, clock: now,
                    },
                    stamp: { deviceId: 'release-smoke', opId, hlc: `${String(now).padStart(13, '0')}:0000:release-smoke`, clock: now },
                    createdAt: now, attempts: 0, status: 'pending',
                }],
            };
        },
    };
}
