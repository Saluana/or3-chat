#!/usr/bin/env node
// Qualify the existing Basic/filesystem browser journey on a disposable local
// deployment. The release workflow supplies the separate loopback Caddy proxy.
import { execFileSync } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBrowserProcess } from './browser-process.mjs';
import { candidateIdentity, qualificationFlags, qualificationResult, writeQualification } from './qualification.mjs';
import {
  assertBasicHealth, assertPackedCandidate, command, deploymentState, disposableDeployment,
  hashTarball, inspectContainer, inspectServices, managedFlags,
} from './managed-qualification.mjs';

const flags = qualificationFlags(process.argv.slice(2), [...managedFlags, '--profile']);
if (!flags) throw new Error('Invalid browser qualification arguments.');
const image = flags['--image'], operator = flags['--operator'];
const tarball = flags['--tarball'], output = flags['--qualification-out'];
const identity = candidateIdentity(image, flags, { requireOperator: true });
if (identity?.profile !== 'basic-sqlite-fs' || !flags['--deployment'] || !tarball) {
  throw new Error('Browser qualification requires the pinned Basic candidate, operator, package and identity.');
}
const { version, sourceSha, candidateDigest: digest, operatorCandidateDigest: operatorDigest } = identity;
const repo = 'ghcr.io/saluana/or3-chat';
const deployment = await disposableDeployment(flags['--deployment'], 'Browser qualification');
const tarballSha256 = await hashTarball(tarball);
assertPackedCandidate(tarball, identity, 'Browser qualification');
const caddyCompose = command('tar', ['-xOf', tarball, 'package/assets/compose.public.yaml']);
const caddyImage = caddyCompose.match(/^\s*image:\s*(caddy:\S+@sha256:[0-9a-f]{64})\s*$/m)?.[1];
const caddyBytes = execFileSync('tar', ['-xOf', tarball, 'package/assets/Caddyfile'], { timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024 });
if (!caddyImage || !process.env.OR3_SMOKE_CADDYFILE) throw new Error('Browser qualification requires the packaged proxy configuration.');

const imageMatches = (reference, expected) => reference === `${repo}@${expected}` || reference === (expected === digest ? image : operator);
const onlyPort = (service, target, port) => {
  const entries = service.NetworkSettings?.Ports?.[`${target}/tcp`];
  return Array.isArray(entries) && entries.length === 1 && entries[0].HostIp === '127.0.0.1' && entries[0].HostPort === port;
};
function basicProfile(container) {
  const entries = container.Config?.Env;
  if (!Array.isArray(entries)) return false;
  const env = {};
  for (const entry of entries) {
    if (typeof entry !== 'string' || !entry.includes('=')) return false;
    const index = entry.indexOf('='); const key = entry.slice(0, index);
    if (!key || Object.hasOwn(env, key)) return false;
    env[key] = entry.slice(index + 1);
  }
  const fixed = {
    AUTH_PROVIDER: 'basic-auth', OR3_AUTH_PROVIDER: 'basic-auth', SSR_AUTH_ENABLED: 'true',
    OR3_SYNC_ENABLED: 'true', OR3_CLOUD_SYNC_ENABLED: 'true', OR3_SYNC_PROVIDER: 'sqlite',
    OR3_STORAGE_ENABLED: 'true', OR3_CLOUD_STORAGE_ENABLED: 'true', OR3_STORAGE_PROVIDER: 'fs',
    NUXT_PUBLIC_STORAGE_PROVIDER: 'fs', OR3_SQLITE_DRIVER: 'better-sqlite3',
    NUXT_AUTH_ENABLED: 'true', NUXT_AUTH_PROVIDER: 'basic-auth', NUXT_PUBLIC_AUTH_PROVIDER: 'basic-auth', NUXT_PUBLIC_SSR_AUTH_ENABLED: 'true',
    NUXT_SYNC_ENABLED: 'true', NUXT_PUBLIC_SYNC_ENABLED: 'true', NUXT_SYNC_PROVIDER: 'sqlite', NUXT_PUBLIC_SYNC_PROVIDER: 'sqlite',
    NUXT_STORAGE_ENABLED: 'true', NUXT_PUBLIC_STORAGE_ENABLED: 'true', NUXT_STORAGE_PROVIDER: 'fs',
  };
  const ambiguous = /^(?:RUNTIME_CONFIG$|NUXT_(?:AUTH|SYNC|STORAGE|PUBLIC)$|NITRO_ENV_(?:PREFIX|EXPANSION)$|NITRO_(?:AUTH|SYNC|STORAGE|PUBLIC)(?:_|$))/;
  return !Object.keys(env).some((key) => ambiguous.test(key)) && Object.entries(fixed).every(([key, expected]) => env[key] === undefined || env[key] === expected) &&
    (env.OR3_AUTH_PROVIDER || env.AUTH_PROVIDER) === 'basic-auth' && env.SSR_AUTH_ENABLED === 'true' &&
    (env.OR3_CLOUD_SYNC_ENABLED || env.OR3_SYNC_ENABLED) === 'true' && env.OR3_SYNC_PROVIDER === 'sqlite' &&
    (env.OR3_CLOUD_STORAGE_ENABLED || env.OR3_STORAGE_ENABLED) === 'true' && (env.OR3_STORAGE_PROVIDER || env.NUXT_PUBLIC_STORAGE_PROVIDER) === 'fs';
}
async function observe() {
  const state = await deploymentState(deployment, 'Browser qualification');
  if (state.appVersion !== version || state.imageDigest !== digest || !imageMatches(state.image, digest)) {
    throw new Error('Browser qualification deployment state mismatch.');
  }
  const mismatch = 'Browser qualification running image identity mismatch.';
  const { ids, containers: [app, sidecar] } = inspectServices(deployment, state, {
    missing: 'Browser qualification cannot identify both running services.', mismatch,
  });
  const proxy = inspectContainer('or3-candidate-caddy');
  if (!basicProfile(app)) throw new Error('Browser qualification effective provider profile mismatch.');
  if (!imageMatches(app.Config.Image, digest) || !imageMatches(sidecar.Config.Image, operatorDigest)) {
    throw new Error(mismatch);
  }
  const appNetworks = new Set(Object.values(app.NetworkSettings?.Networks ?? {}).map((n) => n.NetworkID));
  const proxyNetworks = Object.values(proxy.NetworkSettings?.Networks ?? {}).map((n) => n.NetworkID);
  const mounts = (proxy.Mounts ?? []).filter((mount) => mount.Destination === '/etc/caddy/Caddyfile');
  if (!proxy.State?.Running || proxy.Config?.Image !== caddyImage || mounts.length !== 1 || mounts[0].RW !== false || await realpath(mounts[0].Source) !== await realpath(process.env.OR3_SMOKE_CADDYFILE) || !(await readFile(mounts[0].Source)).equals(caddyBytes) || !onlyPort(app, 3000, '3017') || !onlyPort(proxy, 3018, '3018') || !proxyNetworks.some((network) => network && appNetworks.has(network))) throw new Error('Browser qualification proxy route mismatch.');
  for (const [ref, container] of [[image, app], [operator, sidecar], [caddyImage, proxy]]) {
    const inspected = JSON.parse(command('docker', ['image', 'inspect', '--format', '{{json .}}', ref]));
    if (!inspected.Id || inspected.Id !== container.Image) throw new Error('Browser qualification container image ID mismatch.');
    const labels = inspected.Config?.Labels;
    if (ref !== caddyImage && (labels?.['org.opencontainers.image.revision'] !== sourceSha || labels?.['org.opencontainers.image.version'] !== version)) throw new Error('Browser qualification image labels mismatch.');
  }
  assertBasicHealth(ids[0], 'Browser qualification deep-health provider mismatch.');
  if (!proxy.Id) throw new Error('Browser qualification proxy identity is missing.');
  return [...ids, proxy.Id];
}

const before = await observe();
const smoke = fileURLToPath(new URL('./smoke-browser.mjs', import.meta.url));
async function browser(url, hydrationOnly) {
  const env = { ...process.env, OR3_SMOKE_URL: url };
  env.OR3_SMOKE_ARTIFACT_DIR = resolve(process.env.OR3_SMOKE_ARTIFACT_DIR ?? 'output/browser-smoke', hydrationOnly ? 'proxy' : 'full');
  if (hydrationOnly) { env.OR3_SMOKE_HYDRATION_ONLY = '1'; delete env.OR3_SMOKE_SECURITY_ORIGIN; }
  else { delete env.OR3_SMOKE_HYDRATION_ONLY; env.OR3_SMOKE_SECURITY_ORIGIN = 'https://localhost:3018'; }
  const result = await runBrowserProcess(smoke, { cwd: deployment, env });
  if (result.timedOut || result.code !== 0) throw new Error('Browser qualification journey failed.');
}
await browser('https://localhost:3018', true);
await browser('http://127.0.0.1:3017', false);
const after = await observe();
if (before.some((id, index) => id !== after[index]) || await hashTarball(tarball) !== tarballSha256) throw new Error('Browser qualification deployment or package changed during the journey.');
await writeQualification(output, qualificationResult('browser', identity, tarballSha256));
console.log(`Wrote Basic browser qualification to ${output}`);
