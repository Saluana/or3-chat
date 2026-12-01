import { readOperatorConfig } from '../../../../shared/config/operator-config.mjs';
import type { Mode } from '../deployment/contracts';
import { redact } from '../util/primitives';
import { run } from './command-runner';
import { captureComposeDiagnostics, composeArgs, diagnostics } from './compose';



export const HEALTH_SCRIPT = "const fs=require('node:fs');try{const auth=process.env.AUTH_PROVIDER||process.env.OR3_AUTH_PROVIDER||'basic-auth',storage=process.env.NUXT_PUBLIC_STORAGE_PROVIDER||'fs',sync=process.env.OR3_SYNC_PROVIDER||'sqlite';if(sync!=='sqlite'||!(auth==='basic-auth'&&storage==='fs'||auth==='clerk'&&storage==='s3')||process.env.AUTH_PROVIDER&&process.env.OR3_AUTH_PROVIDER&&process.env.AUTH_PROVIDER!==process.env.OR3_AUTH_PROVIDER)throw Error('profile');fs.accessSync('/data',fs.constants.R_OK|fs.constants.W_OK);const paths=auth==='basic-auth'?[process.env.OR3_BASIC_AUTH_DB_PATH,process.env.OR3_SQLITE_DB_PATH]:[process.env.OR3_SQLITE_DB_PATH];if(paths.some(p=>!p))throw Error('database path');for(const path of paths){const fd=fs.openSync(path,'r+');fs.closeSync(fd)}}catch{process.exit(1)}fetch('http://127.0.0.1:3000/api/health?deep=true').then(async response=>{const body=await response.json().catch(()=>({}));if(!response.ok||body.status!=='ok'||body.providers?.auth?.provider!==(process.env.AUTH_PROVIDER||process.env.OR3_AUTH_PROVIDER||'basic-auth')||body.providers?.sync?.provider!=='sqlite'||body.providers?.storage?.provider!==(process.env.NUXT_PUBLIC_STORAGE_PROVIDER||'fs'))process.exit(1)}).catch(()=>process.exit(1))";

export const VERIFY_DATABASES_SCRIPT = `
const fs = require('node:fs');
const Database = require('/app/.output/server/node_modules/better-sqlite3');
const results = [];
const auth = process.env.AUTH_PROVIDER || process.env.OR3_AUTH_PROVIDER || 'basic-auth';
const storage = process.env.NUXT_PUBLIC_STORAGE_PROVIDER || 'fs', sync = process.env.OR3_SYNC_PROVIDER || 'sqlite';
if (sync !== 'sqlite' || !(auth === 'basic-auth' && storage === 'fs' || auth === 'clerk' && storage === 's3') || process.env.AUTH_PROVIDER && process.env.OR3_AUTH_PROVIDER && process.env.AUTH_PROVIDER !== process.env.OR3_AUTH_PROVIDER) throw new Error('Unsupported auth profile');
const paths = auth === 'basic-auth' ? [process.env.OR3_BASIC_AUTH_DB_PATH, process.env.OR3_SQLITE_DB_PATH] : [process.env.OR3_SQLITE_DB_PATH];
if (paths.some(path => !path)) throw new Error('Missing managed database path');
for (const path of paths) {
  const info = fs.statSync(path);
  if (info.uid !== 65532 || info.gid !== 65532) throw new Error(path + ' must be owned by 65532:65532');
  const db = new Database(path, { readonly: true, fileMustExist: true });
  const quickCheck = db.pragma('quick_check', { simple: true });
  const tables = db.prepare("select count(*) as count from sqlite_master where type = 'table'").get().count;
  db.close();
  if (quickCheck !== 'ok') throw new Error(path + ' quick_check failed: ' + quickCheck);
  results.push({ path, quickCheck, tables });
}
if (process.env.OR3_FORCE_HTTPS === 'true' && process.env.NUXT_SECURITY_PROXY_TRUST_PROXY !== 'true') {
  throw new Error('NUXT_SECURITY_PROXY_TRUST_PROXY must be true for a managed public deployment');
}
console.log(JSON.stringify(results));
`;
const CONTAINER_NODE = '/nodejs/bin/node';
const LEGACY_CONTAINER_NODE = '/usr/local/bin/node';
const CONTAINER_NODE_SHELL = `if [ -x ${CONTAINER_NODE} ]; then exec ${CONTAINER_NODE} -e "$1"; elif [ -x ${LEGACY_CONTAINER_NODE} ]; then exec ${LEGACY_CONTAINER_NODE} -e "$1"; else exit 127; fi`;

export function containerNodeCommand(script: string) {
  return ['sh', '-c', CONTAINER_NODE_SHELL, 'or3-node', script];
}

export async function waitForDeepHealthWithArgs(composeCommand: string[], directory: string, secrets: string[] = []) {
  const startedAt = Date.now();
  const timeoutSeconds = readOperatorConfig(directory, {}).operations?.deadlines?.startupHealthSeconds ?? 180;
  const deadline = startedAt + timeoutSeconds * 1000;
  let lastError = 'health check did not complete';
  let lastProgressAt = startedAt;
  while (Date.now() < deadline) {
    const result = await run('docker', [
      ...composeCommand,
      'exec', '-T', 'or3', ...containerNodeCommand(HEALTH_SCRIPT),
    ], directory, undefined, deadline - Date.now());
    if (result.ok) return;
    lastError = redact(result.stderr, secrets);
    // Bounded waits must still surface progress every 15 seconds.
    if (Date.now() - lastProgressAt >= 15_000) {
      console.error(`Waiting for OR3 deep health (${Math.round((Date.now() - startedAt) / 1000)}s elapsed)…`);
      lastProgressAt = Date.now();
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(1000, Math.max(0, deadline - Date.now()))));
  }
  throw new Error(`OR3 deep health did not pass within ${timeoutSeconds} seconds. Last error: ${lastError}`);
}

export async function waitForDeepHealth(directory: string, mode: Mode, secrets: string[] = []) {
  try {
    await waitForDeepHealthWithArgs(composeArgs(directory, mode), directory, secrets);
  } catch (error) {
    const captured = await captureComposeDiagnostics(directory, mode, secrets).catch((captureError) =>
      redact(`Diagnostics capture failed: ${captureError instanceof Error ? captureError.message : String(captureError)}`, secrets),
    );
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nCaptured Docker diagnostics:\n${captured}\nDiagnostics: ${diagnostics(directory, mode)}`);
  }
}

/** Bounded single-shot health probe for status: ok | degraded | unreachable. */
export async function probeDeepHealth(directory: string, mode: Mode) {
  const result = await run('docker', [...composeArgs(directory, mode, ['exec', '-T', 'or3', ...containerNodeCommand(HEALTH_SCRIPT)])], directory);
  if (result.ok) return 'ok' as const;
  const ps = await run('docker', [...composeArgs(directory, mode, ['ps', '-q', 'or3'])], directory);
  if (ps.ok && ps.stdout.trim()) return 'degraded' as const;
  return 'unreachable' as const;
}

/** Exact current ledger/singleton inspection through the image's native reader. */
export async function inspectInstalledHistory(directory: string, mode: Mode): Promise<string> {
  const result = await run('docker', composeArgs(directory, mode, ['exec','-T','or3','sh','-c',
    'if [ -x /nodejs/bin/node ]; then exec /nodejs/bin/node "$@"; else exec node "$@"; fi',
    'or3-installed-history','/app/scripts/docker/backup-inspect.mjs','sync','/data/sync.sqlite']), directory);
  let value: { healthy?: boolean; complete?: boolean; historyIncarnation?: string } = {};
  try { value = JSON.parse(result.stdout) as typeof value; } catch { /* Refuse below. */ }
  if (!result.ok || !value.healthy || !value.complete || typeof value.historyIncarnation !== 'string' || !/^[\x00-\x7f]{1,128}$/.test(value.historyIncarnation)) throw new Error('Installed history ledger/singleton inspection failed; admission remains closed');
  return value.historyIncarnation;
}
