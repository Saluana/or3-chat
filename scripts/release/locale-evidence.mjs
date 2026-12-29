import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

// GLIBC-SA-2026-0036 concerns locale data generated from two charmaps.
// The gconv shared objects are not those charmaps. Upstream changed only
// localedata/charmaps/{CP1255,CP1258} in 622b721b2376ca512bcc4e671c26f1de9555d9a8.
export function localeFinding(report, platform) {
  const arch = platform.split('/')[1];
  const blocking = report.Results.flatMap(target => target.Vulnerabilities ?? [])
    .filter(v => ['HIGH', 'CRITICAL'].includes(v.Severity));
  const [issue] = blocking;
  const purl = `pkg:deb/debian/libc6@2.41-12%2Bdeb13u6?arch=${arch}&distro=debian-13.8`;
  if (blocking.length !== 1 || issue.VulnerabilityID !== 'CVE-2026-146838' ||
      issue.Severity !== 'HIGH' || issue.PkgIdentifier?.PURL !== purl ||
      report.Metadata?.ImageConfig?.architecture !== arch ||
      !/^sha256:[a-f0-9]{64}$/.test(report.Metadata.ImageID)) return null;
  return { arch, purl, imageId: report.Metadata.ImageID };
}

export function localeAbsent(files, arch) {
  const triplet = { amd64: 'x86_64', arm64: 'aarch64' }[arch];
  const names = files.split('\n').map(name => name.replace(/^\.\//, ''));
  return Boolean(triplet && names.includes('nodejs/bin/node') &&
    names.includes(`usr/lib/${triplet}-linux-gnu/libc.so.6`) &&
    !names.some(name => /(^|\/)(LC_CTYPE|locale-archive[^/]*|localedef|CP125[58](?:\.gz)?)$/i.test(name)));
}

// List each verified archive without unpacking or executing image contents.
// Keep at most one compressed layer on disk and stream its hash during download.
export async function imageInventory(indexDigest, { arch, imageId }) {
  const repository = 'saluana/or3-chat';
  const auth = await fetch(`https://ghcr.io/token?service=ghcr.io&scope=repository:${repository}:pull`, { signal: AbortSignal.timeout(30000) });
  if (!auth.ok) throw new Error(`Anonymous pull authorization failed (${auth.status})`);
  const { token } = await auth.json();
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json' };
  async function get(kind, digest) {
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('Expected a pinned OCI digest');
    const response = await fetch(`https://ghcr.io/v2/${repository}/${kind}/${digest}`, { headers, signal: AbortSignal.timeout(90000) });
    if (!response.ok) throw new Error(`Registry HTTP ${response.status} for ${digest}`);
    return response;
  }
  async function manifest(digest) {
    const data = Buffer.from(await (await get('manifests', digest)).arrayBuffer());
    if ('sha256:' + createHash('sha256').update(data).digest('hex') !== digest) throw new Error('Manifest digest mismatch');
    return JSON.parse(data);
  }
  const index = await manifest(indexDigest);
  const matches = index.manifests.filter(m => m.platform?.os === 'linux' && m.platform.architecture === arch);
  if (matches.length !== 1) throw new Error('Expected exactly one matching platform');
  const selected = await manifest(matches[0].digest);
  if (selected.config.digest !== imageId) throw new Error('Scanner image ID mismatch');
  const dir = await mkdtemp(join(tmpdir(), 'or3-inventory-'));
  const archive = join(dir, 'layer.tar');
  const listing = [indexDigest, matches[0].digest, imageId];
  try {
    for (const { digest } of selected.layers) {
      const hash = createHash('sha256');
      const response = await get('blobs', digest);
      await pipeline(response.body, async function* (chunks) {
        for await (const chunk of chunks) { hash.update(chunk); yield chunk; }
      }, createWriteStream(archive, { mode: 0o600 }));
      if ('sha256:' + hash.digest('hex') !== digest) throw new Error('Layer digest mismatch');
      const { stdout } = await promisify(execFile)('tar', ['-tf', archive], { maxBuffer: 32 * 1024 * 1024 });
      listing.push(digest, stdout);
    }
    return listing.join('\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
