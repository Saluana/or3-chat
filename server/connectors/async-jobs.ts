import { asConnectorRecord } from '~/utils/connectors/mcp-client';
import type { ConnectorJobStatus } from '~~/shared/chat/cloud-connectors';

export type RemoteConnectorJob = { id: string; statusAction: string; url?: string };
type Snapshot = { state: ConnectorJobStatus['state']; delay: number };
const notionTaskId = /^task_[A-Za-z0-9_-]{1,120}$/;

function objectResult(serialized: string) {
    try {
        const result = asConnectorRecord(JSON.parse(serialized));
        if (result?.isError === true || typeof result?.text !== 'string') return;
        return asConnectorRecord(JSON.parse(result.text));
    } catch { return; }
}

function notionTask(serialized: string) {
    const data = objectResult(serialized);
    return data?.object === 'async_task' && typeof data.id === 'string' && notionTaskId.test(data.id) ? data : undefined;
}

function notionPageUrl(value: unknown) {
    if (typeof value !== 'string' || value.length > 2048) return;
    if (/^[\da-f]{32}$/i.test(value) || /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value))
        return 'https://app.notion.com/p/' + value.replace(/-/g, '');
    try {
        const url = new URL(value);
        if (url.protocol === 'https:' && !url.username && !url.password &&
            ['notion.so', 'www.notion.so', 'app.notion.com'].includes(url.host)) return url.href;
    } catch { /* Not a safe link; keep the outcome without it. */ }
}

/** Provider-specific recognition stays here; the receipt and card only know job states. */
export function discoverConnectorJob(endpoint: string, action: string, args: Record<string, unknown>, result: string) {
    const url = new URL(endpoint);
    if (url.origin !== 'https://mcp.notion.com' || !['/mcp', '/sse', '/'].includes(url.pathname) ||
        !['notion-create-pages', 'notion-update-page'].includes(action) || args.allow_async !== true) return;
    const task = notionTask(result);
    if (!task || task.status !== 'queued' && task.status !== 'running' && task.status !== 'retrying') return;
    return { job: { id: task.id as string, statusAction: 'notion-get-async-task', url: notionPageUrl(args.page_id) },
        delay: delay(task.poll_after_seconds) };
}

function delay(seconds: unknown) {
    return typeof seconds === 'number' && Number.isFinite(seconds)
        ? Math.min(30_000, Math.max(2_000, seconds * 1_000)) : 4_000;
}

export function connectorJobSnapshot(job: RemoteConnectorJob, result: string): Snapshot & { url?: string } {
    const task = notionTask(result);
    if (task?.id !== job.id) return { state: 'unknown', delay: 0 };
    if (task.status === 'succeeded') {
        const value = asConnectorRecord(task.result);
        const page = asConnectorRecord(Array.isArray(value?.pages) ? value.pages[0] : value?.page);
        return { state: value?.isError === true ? 'failed' : 'complete', delay: 0,
            url: notionPageUrl(page?.url ?? value?.url) ?? job.url };
    }
    if (task.status === 'failed') return { state: 'failed', delay: 0 };
    if (['queued', 'running', 'retrying'].includes(String(task.status))) return { state: 'working', delay: delay(task.poll_after_seconds) };
    return { state: 'unknown', delay: 0 };
}
