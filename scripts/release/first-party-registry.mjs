import { spawn } from 'node:child_process';

export function requireExactVersion(name, version) {
  if (!/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(String(version))) {
    throw new Error(`First-party dependency ${name} must use an exact published version, got ${version}.`);
  }
}

export function checkRegistryVersion(name, version) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('npm', ['view', `${name}@${version}`, 'version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', rejectPromise);
    child.once('exit', (code) => {
      if (code === 0 && stdout.trim() === version) return resolvePromise();
      rejectPromise(new Error(`Missing registry dependency ${name}@${version}: ${stderr.trim() || stdout.trim()}`));
    });
  });
}
