#!/usr/bin/env node
/** Opt-in remote fixture. Never read a configured bucket name or use the app's storage prefix. */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { qualifyDeletion, validateUploadSignature, type Checkpoint, type ProbeTransport } from './s3-deletion-probe';
import { withDeletionReceipts } from './s3-deletion-receipt';

async function main() {
    const [flag, file, ...extra] = process.argv.slice(2);
    if (flag !== '--env' || !file || extra.length) {
        console.error('Pass --env <private S3 environment file> as the only option.');
        process.exitCode = 1;
        return;
    }
    const report = await withDeletionReceipts(process.cwd(), checkpoint => run(file, checkpoint));
    console.log(JSON.stringify(report, null, 2));
    if (!report.success) process.exitCode = 1;
}

async function run(file: string, checkpoint: Checkpoint) {
    const env = parseEnv(await readFile(file, 'utf8'));
    const endpoint = new URL(env.OR3_STORAGE_S3_ENDPOINT ?? '');
    const accessKeyId = env.OR3_STORAGE_S3_ACCESS_KEY_ID;
    const secretAccessKey = env.OR3_STORAGE_S3_SECRET_ACCESS_KEY;
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
    if (!accessKeyId || !secretAccessKey || endpoint.username || endpoint.password ||
        endpoint.search || endpoint.hash || endpoint.pathname !== '/' ||
        !(endpoint.protocol === 'https:' || (local && endpoint.protocol === 'http:'))) {
        throw new Error('Invalid S3 fixture configuration');
    }
    const require = createRequire(resolve('node_modules/or3-provider-s3/package.json'));
    const sdk = require('@aws-sdk/client-s3') as typeof import('@aws-sdk/client-s3');
    const { getSignedUrl } = require('@aws-sdk/s3-request-presigner') as
        typeof import('@aws-sdk/s3-request-presigner');
    const client = new sdk.S3Client({
        endpoint: endpoint.origin, region: env.OR3_STORAGE_S3_REGION || 'us-east-1',
        credentials: { accessKeyId, secretAccessKey, sessionToken: env.OR3_STORAGE_S3_SESSION_TOKEN },
        forcePathStyle: true, maxAttempts: 1, requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        requestHandler: { connectionTimeout: 10_000, socketTimeout: 20_000 },
    });
    const transport: ProbeTransport = {
        send(operation, input) {
            // Dynamic dispatch is limited to the probe's closed operation union.
            const Command = sdk[`${operation}Command`] as unknown as
                new (args: Record<string, unknown>) => Parameters<typeof client.send>[0];
            return client.send(new Command(input), {
                abortSignal: AbortSignal.timeout(30_000),
            }) as ReturnType<ProbeTransport['send']>;
        },
        async signUpload(input) {
            const headers = {
                ...(input.IfNoneMatch ? { 'if-none-match': '*' } : {}),
                'x-amz-checksum-sha256': String(input.ChecksumSHA256),
            };
            const url = await getSignedUrl(client, new sdk.PutObjectCommand(input), {
                expiresIn: 300, signableHeaders: new Set(Object.keys(headers)),
                unhoistableHeaders: new Set(Object.keys(headers)),
            });
            validateUploadSignature(new URL(url), endpoint.origin, !!input.IfNoneMatch);
            return async () => {
                const response = await fetch(url, { method: 'PUT', headers, body: String(input.Body),
                    redirect: 'error', signal: AbortSignal.timeout(30_000) });
                await response.body?.cancel();
                return response.status;
            };
        },
    };
    try {
        return { endpoint: endpoint.origin, ...await qualifyDeletion(transport, undefined, checkpoint) };
    } finally {
        client.destroy();
    }
}

// SDK errors and signed URLs can contain sensitive data. Never serialize them.
main().catch(() => {
    console.error('S3 deletion qualification failed. Check configuration, the run lock and private receipts. Do not reuse a previous result.');
    process.exitCode = 1;
});
