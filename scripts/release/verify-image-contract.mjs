#!/usr/bin/env node
// The candidate workflow's image and operator contract checks, with an
// optional two-profile evidence result. This does not promote either image.
import { probeCommand } from './image-probe.mjs';
import { candidateFlags, candidateIdentity, operatorFlags, qualificationFlags, qualificationResult, writeQualification } from './qualification.mjs';

const [image, ...args] = process.argv.slice(2);
const flags = qualificationFlags(args, [...candidateFlags, '--profile', ...operatorFlags]);
if (!flags) throw new Error('Invalid image qualification arguments.');
const identity = candidateIdentity(image, flags, { requireOperator: true });
if (!identity) throw new Error('Image qualification requires pinned app and operator candidates with matching identity.');
const { candidateDigest: digest, operatorCandidateDigest: operatorDigest } = identity;
const operator = flags['--operator'];
const output = flags['--qualification-out'];
const command = (executable, args) => probeCommand('image', executable, args);

for (const [ref, expected] of [[image, digest], [operator, operatorDigest]]) {
  const inspected = command('docker', ['buildx', 'imagetools', 'inspect', ref.slice(0, ref.lastIndexOf('@'))]);
  const resolvedDigest = inspected.match(/^\s*Digest:\s*(sha256:[0-9a-f]{64})\s*$/m)?.[1];
  if (resolvedDigest !== expected || !/^\s*Platform:\s*linux\/amd64\s*$/m.test(inspected) || !/^\s*Platform:\s*linux\/arm64(?:\/v8)?\s*$/m.test(inspected)) throw new Error('Image contract digest or platform mismatch.');
}
for (const ref of [image, operator]) command('docker', ['pull', '--platform', 'linux/amd64', ref]);
for (const [ref, entrypoint] of [[image, '/nodejs/bin/node'], [operator, '/usr/local/bin/node']]) {
  if (command('docker', ['run', '--rm', '--platform', 'linux/amd64', '--entrypoint', entrypoint, ref, '--version']) !== process.version) throw new Error('Image Node version does not match the qualification runner.');
}
const previousVersion = command('npm', ['view', '@or3/cloud', 'version']);
if (!/^\d+\.\d+\.\d+$/.test(previousVersion)) throw new Error('Previous published Cloud version is invalid.');
const operatorProbe = `
install_dir=/tmp/operator-package-probe
mkdir -m 700 "$install_dir"
HOME="$install_dir" /usr/local/bin/docker manifest inspect "$1" >/dev/null
node -e 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify({private:true,dependencies:{"@or3/cloud":process.argv[2]}}))' "$install_dir/package.json" "$2"
cd "$install_dir"
HOME="$install_dir" NPM_CONFIG_CACHE="$install_dir/npm-cache" NPM_CONFIG_LOGLEVEL=error \\
  NPM_CONFIG_REGISTRY=https://registry.npmjs.org/ NPM_CONFIG_IGNORE_SCRIPTS=true \\
  NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false \\
  NPM_CONFIG_USERCONFIG="$install_dir/disabled-user.npmrc" \\
  NPM_CONFIG_GLOBALCONFIG="$install_dir/disabled-global.npmrc" \\
  /usr/local/bin/node /usr/local/lib/node_modules/npm/bin/npm-cli.js install \\
    --save-exact --package-lock=true --ignore-scripts --no-audit --no-fund
test "$(/usr/local/bin/node /usr/local/lib/node_modules/npm/bin/npm-cli.js --version)" = 11.6.2`;
command('docker', ['run', '--rm', '--platform', 'linux/amd64', '--read-only', '--tmpfs', '/tmp:size=128m', '--user', '1001:1001', '--entrypoint', '/bin/sh', operator, '-ec', operatorProbe, '_', image, previousVersion]);
await writeQualification(output, qualificationResult('imageContract', identity));
console.log(`Wrote image contract qualification to ${output}`);
