import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { parseEnv } from 'node:util';
import {
    CreateBucketCommand, DeleteBucketCommand, DeleteObjectCommand, GetBucketVersioningCommand,
    HeadBucketCommand, ListObjectVersionsCommand, PutBucketCorsCommand, PutBucketVersioningCommand, S3Client,
} from '@aws-sdk/client-s3';

/** Only connection fields may come from the private file. Never import bucket settings. */
export async function readGenerationTestConnection(path: string | undefined) {
    if (!path || !isAbsolute(path)) throw new Error('Missing absolute test environment path');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await file.stat();
        if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 64 * 1024) throw new Error('Expected private environment file');
        const env = parseEnv(await file.readFile('utf8'));
        const endpoint = new URL(env.OR3_STORAGE_S3_ENDPOINT ?? '');
        const accessKeyId = env.OR3_STORAGE_S3_ACCESS_KEY_ID?.trim();
        const secretAccessKey = env.OR3_STORAGE_S3_SECRET_ACCESS_KEY?.trim();
        const sessionToken = env.OR3_STORAGE_S3_SESSION_TOKEN?.trim();
        if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.pathname !== '/' ||
            endpoint.search || endpoint.hash || !accessKeyId || !secretAccessKey) throw new Error('Invalid test connection');
        return { endpoint: endpoint.origin, region: env.OR3_STORAGE_S3_REGION?.trim() || 'us-east-1',
            credentials: { accessKeyId, secretAccessKey, ...(sessionToken && { sessionToken }) } };
    } finally { await file.close(); }
}

export function newBrowserFixture() {
    const namespace = randomUUID();
    return { namespace, prefix: 'probe-' + namespace + '/', bucket: 'or3-e2e-v1-' + randomUUID().replaceAll('-', '') };
}

/** The cleanup authority exists only after this invocation's CreateBucket succeeded. */
export function versionedBrowserBucket(connection: Awaited<ReturnType<typeof readGenerationTestConnection>>) {
    const { bucket, namespace, prefix } = newBrowserFixture();
    const client = new S3Client({ ...connection, forcePathStyle: true, maxAttempts: 1,
        requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });
    const timeout = () => ({ abortSignal: AbortSignal.timeout(30_000) });
    const scope = { Bucket: bucket };
    const receipt = { bucket, namespace, created: false, deletedVersions: 0, removed: false };

    async function assertMissing() {
        try { await client.send(new HeadBucketCommand(scope), timeout()); }
        catch (error) {
            if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return;
            throw error;
        }
        throw new Error('Bucket absence unconfirmed');
    }

    async function list() {
        const page = await client.send(new ListObjectVersionsCommand({ ...scope, MaxKeys: 1000 }), timeout());
        // Both scenarios fit on one page. Inspect the whole bucket, including
        // delete markers, before removing any version.
        const entries = [...page.Versions ?? [], ...page.DeleteMarkers ?? []];
        const root = prefix + 'or3-generations-v1/' + namespace + '/';
        if (page.IsTruncated !== false || entries.some(({ Key, VersionId }) =>
            !Key?.startsWith(root) || !VersionId?.trim() || VersionId === 'null')) throw new Error('Unexpected fixture contents');
        return entries;
    }

    async function create() {
        if (receipt.created) throw new Error('Fixture already created');
        await assertMissing();
        await client.send(new CreateBucketCommand(scope), timeout());
        receipt.created = true;
    }

    async function configure(port: number) {
        if (!receipt.created || !Number.isInteger(port) || port < 1 || port > 65535 || (await list()).length) throw new Error('Invalid fixture');
        await client.send(new PutBucketVersioningCommand({ ...scope, VersioningConfiguration: { Status: 'Enabled' } }), timeout());
        if ((await client.send(new GetBucketVersioningCommand(scope), timeout())).Status !== 'Enabled') throw new Error('Versioning unavailable');
        await client.send(new PutBucketCorsCommand({ ...scope, CORSConfiguration: { CORSRules: [{
            AllowedOrigins: ['http://127.0.0.1:' + port], AllowedMethods: ['GET', 'PUT', 'HEAD'],
            AllowedHeaders: ['Content-Type', 'Content-MD5', 'If-None-Match', 'x-amz-*', 'Range'],
            ExposeHeaders: ['ETag', 'Content-Length', 'x-amz-version-id'], MaxAgeSeconds: 300,
        }] } }), timeout());
    }

    async function cleanup() {
        if (!receipt.created || receipt.removed) return;
        for (const { Key, VersionId } of await list()) {
            await client.send(new DeleteObjectCommand({ ...scope, Key, VersionId }), timeout());
            receipt.deletedVersions++;
        }
        if ((await list()).length) throw new Error('Versions remain');
        await client.send(new DeleteBucketCommand(scope), timeout());
        await assertMissing();
        receipt.removed = true;
    }
    return { bucket, namespace, prefix, receipt, create, configure, cleanup, destroy: () => client.destroy() };
}
