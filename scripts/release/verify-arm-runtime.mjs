#!/usr/bin/env node
// Opt-in two-profile evidence producer. Mirrors the candidate workflow's arm64
// filesystem and native SQLite probes; it does not enable promotion.
import { probeCommand } from './image-probe.mjs';
import { candidateFlags, candidateIdentity, qualificationFlags, qualificationResult, writeQualification } from './qualification.mjs';

const [image, ...args] = process.argv.slice(2);
const flags = qualificationFlags(args, [...candidateFlags, '--profile']);
if (!flags) throw new Error('Invalid arm64 qualification arguments.');
const identity = candidateIdentity(image, flags);
if (!identity) throw new Error('Arm64 qualification requires a pinned candidate with matching profile, source, digest and run.');
const output = flags['--qualification-out'];
const docker = (args) => probeCommand('arm', 'docker', args);

docker(['run', '--rm', '--platform', 'linux/arm64', '--user', '65532:65532', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m', '--volume', '/data', '--entrypoint', '/bin/sh', image, '-c', 'printf runtime-contract > /data/probe && tar czf /tmp/data.tgz -C /data . && find /data -mindepth 1 -delete && tar xzf /tmp/data.tgz -C /data && test -f /data/probe']);
docker(['run', '--rm', '--platform', 'linux/arm64', '--entrypoint', '/nodejs/bin/node', image, '-e', 'if(process.version!=="v24.24.0"||process.arch!=="arm64")throw Error("Unexpected Node runtime: "+process.version+" "+process.arch); const D=require("/app/.output/server/node_modules/better-sqlite3"); const d=new D(":memory:"); if(d.prepare("select 42 value").get().value!==42)process.exit(1); d.close()']);
await writeQualification(output, qualificationResult('nativeAddonArm64', identity));
console.log(`Wrote arm64 runtime qualification to ${output}`);
