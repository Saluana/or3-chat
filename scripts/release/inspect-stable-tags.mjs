import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';

const receipt = JSON.parse(await readFile('release-artifact/candidate-receipt.json', 'utf8'));
const repository = 'saluana/or3-chat';
const tokenUrl = new URL('https://ghcr.io/token');
tokenUrl.search = new URLSearchParams({ service: 'ghcr.io', scope: `repository:${repository}:pull` }).toString();
const { GITHUB_ACTOR, GH_TOKEN } = process.env;
if (!GITHUB_ACTOR || !GH_TOKEN) throw new Error('GHCR inspection requires the release job credentials.');
const credentials = Buffer.from(`${GITHUB_ACTOR}:${GH_TOKEN}`).toString('base64');
const authorization = await fetch(tokenUrl, { headers: { authorization: `Basic ${credentials}` }, redirect: 'error' });
if (!authorization.ok) throw new Error(`GHCR pull authorization returned HTTP ${authorization.status}`);
const { token } = await authorization.json();
if (typeof token !== 'string' || !token) throw new Error('GHCR did not grant a pull token.');

async function tagExists(tag, digest) {
  const response = await fetch(`https://ghcr.io/v2/${repository}/manifests/${encodeURIComponent(tag)}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
    },
    redirect: 'error',
  });
  if (response.status === 404) {
    const errors = (await response.json().catch(() => null))?.errors;
    if (Array.isArray(errors) && errors.length && errors.every(error => error?.code === 'MANIFEST_UNKNOWN')) return false;
  }
  if (response.status !== 200) throw new Error(`Could not verify GHCR tag ${tag} (HTTP ${response.status}).`);
  const actual = 'sha256:' + createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex');
  if (actual !== digest) throw new Error(`GHCR tag ${tag} exists with a different digest.`);
  return true;
}

const app = await tagExists(receipt.version, receipt.candidateDigest);
const operator = await tagExists(`${receipt.version}-operator`, receipt.operatorCandidateDigest);
await appendFile(process.env.GITHUB_OUTPUT, `app_exists=${app}\noperator_exists=${operator}\n`);
