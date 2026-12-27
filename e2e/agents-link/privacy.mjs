import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

// An ordinary, synced chat as a positive control. Never start a generation.
export async function saveControl(request, origin, content) {
    const headers = { origin, 'x-or3-cloud-intent': 'mutation' };
    const session = await (await request.get('/api/auth/session')).json();
    const scope = { workspaceId: session.session.workspace.id };
    const context = {
        scope,
        historyIncarnationCapability: 'incarnation-v1',
        workspaceItemCapability: 'v1',
        fileKindCapability: 'v1',
    };
    const pull = await request.post('/api/sync/pull', {
        headers,
        data: { ...context, cursor: 0, limit: 1, historyIncarnation: null },
    });
    assert.ok(pull.ok(), 'Control chat discovery failed');
    const { historyIncarnation } = await pull.json();
    const now = Date.now();
    const thread = randomUUID();
    function put(tableName, row, clock) {
        const opId = randomUUID();
        return {
            id: opId,
            tableName,
            operation: 'put',
            pk: row.id,
            attempts: 0,
            status: 'pending',
            createdAt: now,
            payload: { ...row, clock, created_at: now, updated_at: now, deleted: false },
            stamp: {
                deviceId: 'link-e2e',
                opId,
                clock,
                hlc: String(now).padStart(15, '0') + ':00000' + clock + ':link-e2e',
            },
        };
    }
    const push = await request.post('/api/sync/push', {
        headers: { ...headers, 'x-or3-cloud-intent': 'mutation-incarnation-v1' },
        data: {
            ...context,
            historyIncarnation,
            ops: [
                put(
                    'threads',
                    { id: thread, title: 'Ordinary chat', status: 'ready', pinned: false, forked: false },
                    1,
                ),
                put(
                    'messages',
                    { id: randomUUID(), thread_id: thread, role: 'user', index: 0, data: { content } },
                    2,
                ),
            ],
        },
    });
    assert.ok(push.ok(), 'Saving ordinary chat failed ' + push.status());
    const { results } = await push.json();
    assert.ok(results?.length === 2 && results.every((r) => r.success), 'Control chat was not saved');
}

export async function backUp(site) {
    for (const file of ['accounts.sqlite', 'chats.sqlite']) {
        const db = new DatabaseSync(join(site, file), { readOnly: true });
        try {
            await backup(db, join(site, file + '.backup'));
        } finally {
            db.close();
        }
    }
}

export function scan(site, markers) {
    const files = readdirSync(site, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    const hits = [];
    for (const file of files) {
        const path = join(file.parentPath, file.name);
        const bytes = readFileSync(path);
        for (const [mode, names] of Object.entries(markers)) {
            for (const [field, value] of Object.entries(names)) {
                for (const term of [
                    Buffer.from(value),
                    Buffer.from(value, 'utf16le'),
                    Buffer.from(Buffer.from(value).toString('base64')),
                ]) {
                    let count = 0;
                    for (let i = bytes.indexOf(term); i !== -1; i = bytes.indexOf(term, i + term.length)) count++;
                    if (count) hits.push({ mode, field, file: path.slice(site.length + 1), count });
                }
            }
        }
    }
    return {
        files: files.map((entry) => ({ name: join(entry.parentPath, entry.name).slice(site.length + 1) })),
        hits,
    };
}
