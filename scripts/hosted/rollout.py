#!/usr/bin/env python3
"""Installed on the hosted VM. Only the app override and app container change."""
import configparser
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

RELEASE_LOCK = Path('/run/lock/or3-release.lock')
ROOT = Path('/srv/or3')
STORE = Path('/mnt/or3')
BACKUP = STORE / 'backup-state'
CACHE = Path('/var/cache/or3-ui/_nuxt')
APP = 'or3-production-app-1'
GATE = 'or3-production-gate-1'
STATE = ROOT / 'ui-state.json'
PENDING = ROOT / 'ui-pending.json'
OVERRIDE = ROOT / 'ui.yaml'
COMPOSE = ['docker', 'compose', '-f', 'compose.yaml', '-f', 'console.yaml',
           '-f', 'ui.yaml', '--profile', 'private']
ASSET = re.compile(r'[A-Za-z0-9_.-]*[A-Za-z0-9_-]{8}\.(?:m?js|css|woff2|webp|avif|png|wasm)')
REV = re.compile('[a-f0-9]{40}')
IMAGE = re.compile('sha256:[a-f0-9]{64}')


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def run(*args, timeout=30, stdin=subprocess.DEVNULL):
    return subprocess.run(args, capture_output=True, check=True, stdin=stdin,
                          timeout=timeout).stdout.decode().strip()


def write(path, text):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', delete=False) as out:
        out.write(text)
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, path)


def record(path, value):
    write(path, json.dumps(value, sort_keys=True) + '\n')


def tag(rev):
    require(REV.fullmatch(rev), 'Invalid Git revision')
    return 'or3-production:ui-' + rev


def image(rev, digest):
    require(IMAGE.fullmatch(digest), 'Invalid image ID')
    meta = json.loads(run('docker', 'image', 'inspect', tag(rev)))[0]
    require(meta['Id'] == digest and meta['Architecture'] == 'amd64'
            and meta['Os'] == 'linux'
            and meta['Config']['Labels']['org.opencontainers.image.revision'] == rev,
            'Image ID, architecture or revision mismatch')
    return {'commit': rev, 'id': digest}


def override(target):
    return 'services:\n  app:\n    image: ' + tag(target['commit']) + '\n'


def backup(full=False):
    cfg = configparser.ConfigParser()
    cfg.read('/etc/or3-backup/settings.ini')
    limit = {'daily': 27, 'hourly': 2}[cfg['backup']['schedule']]
    if full:
        limit = 0.5
    marker = BACKUP / 'success'
    key = marker.read_text().strip()
    require(re.fullmatch(r'or3/v1/\d{8}T\d{6}Z-[a-f0-9]{64}\.tar\.zst\.age', key)
            and (BACKUP / Path(key).name).is_file()
            and not (BACKUP / 'failed').exists()
            and 0 <= time.time() - marker.stat().st_mtime < limit * 3600,
            'A recent verified off-host backup is required')
    return key


def get(url):
    # Use the same client as the production runbook. Disable curlrc, never
    # follow redirects, and keep the transfer binary-safe and bounded.
    result = subprocess.run([
        'curl', '-q', '-sS', '--max-time', '8', '--max-filesize', '8388608',
        '-H', 'Cache-Control: no-cache', '-w', r'\n%{http_code}\n%{content_type}', url,
    ], check=True, capture_output=True, timeout=10)
    body, code, mime = result.stdout.rsplit(b'\n', 2)
    require(code == b'200', 'Unexpected HTTP status ' + code.decode())
    return body, mime.split(b';')[0].strip().lower()


def running(target):
    require(run('docker', 'inspect', '-f', '{{.Image}} {{.State.Health.Status}}', APP)
            == target['id'] + ' healthy', 'Running app image or health mismatch')


def candidate(entry):
    # Compare both responses against the serving container, not each other alone.
    script = """
const fs = require('node:fs'), crypto = require('node:crypto');
const root = '/app/.output/public';
const { id } = JSON.parse(fs.readFileSync(root + '/_nuxt/builds/latest.json'));
const js = fs.readFileSync(root + process.argv[1]);
if (!id || !js.length) process.exit(1);
console.log(JSON.stringify([id, crypto.createHash('sha256').update(js).digest('hex')]));
"""
    return json.loads(run('docker', 'exec', APP, '/nodejs/bin/node', '-e', script, entry))


def check_origin(origin, suffix):
    result = json.loads(get(origin + '/api/health?deep=true&' + suffix)[0])
    require(result['status'] == 'ok' and not result.get('validation'), 'Deep health failed')
    html, mime = get(origin + '/welcome?check=1&' + suffix)
    require(mime == b'text/html', 'Expected welcome page')
    assets = set(re.findall(rb'/_nuxt/[a-zA-Z0-9_.-]+\.(?:m?js|css)', html))
    match = re.search(rb"""<script\b[^>]*\ssrc=["'](/_nuxt/[\w.-]+\.m?js)["']""", html)
    require(match, 'Missing entry script')
    entry = match.group(1).decode()
    require(ASSET.fullmatch(entry[7:]), 'Invalid entry script path')
    build_id, digest = candidate(entry)
    manifest = json.loads(get(origin + '/_nuxt/builds/latest.json?' + suffix)[0])
    require(manifest['id'] == build_id and f'buildId:"{build_id}"'.encode() in html,
            'Welcome page or manifest is from another build')
    js, mime = get(origin + entry)
    require(mime in (b'text/javascript', b'application/javascript', b'application/x-javascript')
            and hashlib.sha256(js).hexdigest() == digest, 'Invalid entry script')
    return entry, assets


def probe(target, restoring=False):
    running(target)
    suffix = 'ui=' + str(time.time_ns())
    expected = check_origin('http://127.0.0.1:3082', suffix)
    try:
        require(expected == check_origin('https://or3.chat', suffix), 'Public asset mismatch')
    except Exception as error:
        if not restoring:
            raise
        # An edge outage must never put the failed candidate back online.
        print('Restored locally. Public check failed:', error, file=sys.stderr)
        running(target)
        return 'private-only: ' + expected[0]
    running(target)
    return expected[0]


def switch(target, restoring=False):
    image(target['commit'], target['id'])
    write(OVERRIDE, override(target))
    run(*COMPOSE, 'up', '-d', '--wait', '--wait-timeout', '150',
        '--force-recreate', '--no-deps', 'app', timeout=210)
    for attempt in range(5):
        try:
            return probe(target, restoring=restoring)
        except Exception:
            if attempt == 4:
                raise
            time.sleep(4)  # gate DNS can point at the old container for 10s


def archive():
    # Only cache regular static files, never build manifests, maps or app data.
    with tempfile.TemporaryDirectory(dir=CACHE.parent) as tmp:
        run('docker', 'cp', APP + ':/app/.output/public/_nuxt/.', tmp, timeout=90)
        count = 0
        for path in Path(tmp).iterdir():
            if path.is_symlink() or not path.is_file() or not ASSET.fullmatch(path.name):
                continue
            path.chmod(0o644)
            path.touch()
            path.replace(CACHE / path.name)
            count += 1
        require(count, 'No chunks found in running app')
    for path in CACHE.iterdir():
        if ASSET.fullmatch(path.name) and time.time() - path.stat().st_mtime > 86400:
            path.unlink()


def receipt(event, old, target, detail):
    with (ROOT / 'ui-history.jsonl').open('a') as log:
        log.write(json.dumps(dict(time=int(time.time()), event=event, previous=old,
                                  target=target, health=detail)) + '\n')
        log.flush()
        os.fsync(log.fileno())


def recover():
    pending = json.loads(PENDING.read_text())
    old = pending['before']['current']
    try:
        asset = switch(old, restoring=True)
        record(STATE, pending['before'])
        receipt('restored', pending['target'], old, asset)
    except Exception:
        receipt('recovery-failed', pending['target'], old, 'unverified')
        raise
    PENDING.unlink()


def activate(state, target, action):
    old = state['current']
    require(old != target, 'Already active')
    image(target['commit'], target['id'])
    if action != 'rollback':
        require(shutil.disk_usage(CACHE).free > 1024**3, 'Low asset cache space')
        probe(old)
        archive()
    record(PENDING, {'before': state, 'target': target})
    try:
        asset = switch(target, restoring=action == "rollback")
        record(STATE, {'current': target, 'previous': old})
        receipt(action, old, target, asset)
        PENDING.unlink()
    except Exception:
        recover()
        raise


def status(allow_unhealthy=False):
    require(not PENDING.exists(), 'Interrupted rollout. Inspect and recover first.')
    state = json.loads(STATE.read_text())
    current = state['current']
    image(current['commit'], current['id'])
    require(OVERRIDE.read_text() == override(current), 'App override drift')
    if allow_unhealthy:
        require(run('docker', 'inspect', '-f', '{{.Image}}', APP) == current['id'],
                'Running app image mismatch')
    else:
        running(current)
    return state


def receive(rev, digest):
    ref = tag(rev)
    require(IMAGE.fullmatch(digest), 'Invalid image ID')
    if not run('docker', 'image', 'ls', '-q', ref):
        # The client saves by ID without repository tags. Never retag an old release.
        run('docker', 'image', 'load', '--quiet', timeout=900, stdin=sys.stdin)
        require(run('docker', 'image', 'inspect', '-f', '{{.Id}}', digest) == digest,
                'Unexpected loaded image')
        run('docker', 'tag', digest, ref)
    image(rev, digest)


def prune():
    # Delete only successful UI tags, preserving recent and in-use image IDs.
    state = status()
    protected = {item['id'] for item in state.values() if item}
    protected.add(run('docker', 'inspect', '-f', '{{.Image}}', 'or3-production-vault-1'))
    history = (ROOT / 'ui-history.jsonl').read_text().splitlines()
    seen = set()
    for line in reversed(history):
        event = json.loads(line)
        if event['event'] not in ('deploy', 'promote'):
            continue
        target = event['target']
        if target['commit'] in seen:
            continue
        seen.add(target['commit'])
        ref = tag(target['commit'])
        if len(seen) <= 3 or target['id'] in protected or not run('docker', 'image', 'ls', '-q', ref):
            continue
        image(target['commit'], target['id'])
        run('docker', 'image', 'rm', ref)


def main(action, *args):
    os.umask(0o077)
    os.chdir(ROOT)
    require(STORE.is_mount(), 'Data disk not mounted')
    with RELEASE_LOCK.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == 'check-live' and len(args) == 1:
            require(IMAGE.fullmatch(args[0]), 'Invalid image ID')
            print(probe({'id': args[0]}))
            return
        if action in ('status', 'rollback-status') and not args:
            print(json.dumps(status(allow_unhealthy=action == 'rollback-status')))
            return
        if action == 'cached' and len(args) == 2:
            if run('docker', 'image', 'ls', '-q', tag(args[0])):
                image(*args)
                print('cached')
            else:
                print('missing')
            return
        if action == 'receive' and len(args) == 2:
            require(shutil.disk_usage('/var/lib/docker').free > 4 * 1024**3, 'Low Docker space')
            receive(*args)
            return
        with (BACKUP / 'lock').open('a') as guard:
            fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if action == 'recover' and not args:
                recover()
                return
            if action != 'rollback':
                backup(full=action in ('adopt', 'promote'))
            if action == 'preflight' and not args:
                state = status()
                probe(state['current'])
                print(json.dumps(state))
                return
            require('ui.yaml' in run('systemctl', 'show', '-p', 'ExecStart', 'or3-private'),
                    'Startup service is missing the app override')
            if action == 'rollback':
                state = status(allow_unhealthy=True)
                require(len(args) == 2 and state['previous']
                        and state['current']['id'] == args[0]
                        and state['previous']['id'] == args[1], 'Rollback targets changed')
                activate(state, state['previous'], action)
                return
            mounts = json.loads(run('docker', 'inspect', '-f', '{{json .Mounts}}', GATE))
            require(CACHE.is_dir() and any(
                m['Source'] == m['Destination'] == str(CACHE.parent) and not m['RW']
                for m in mounts), 'Gate asset cache missing')
            if action == 'adopt' and len(args) == 2:
                require(not STATE.exists() and not PENDING.exists(), 'Already initialized')
                current = image(*args)
                require(OVERRIDE.read_text() == override(current), 'App override mismatch')
                asset = probe(current)
                record(STATE, {'current': current, 'previous': None})
                receipt('adopt', None, current, asset)
                return
            # A qualified, backward-compatible full release uses exactly
            # the same lock, persistent override and history as UI releases.
            require(action in ('deploy', 'promote') and len(args) == 3, 'Invalid command')
            state = status()
            require(state['current']['id'] == args[0], 'Deployment changed during build')
            target = image(*args[1:])
            activate(state, target, action)
            try:
                prune()
            except Exception as error:
                print('UI image cleanup deferred:', error, file=sys.stderr)


if __name__ == '__main__':
    main(*sys.argv[1:])
