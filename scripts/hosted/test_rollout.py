import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

import rollout as r


class RolloutTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for key in ('STATE', 'PENDING', 'OVERRIDE', 'BACKUP', 'ROOT', 'RELEASE_LOCK', 'CACHE'):
            path = root if key in ('ROOT', 'BACKUP') else root / key
            mock = patch.object(r, key, path)
            mock.start()
            self.addCleanup(mock.stop)
        r.CACHE.mkdir()
        self.a = {'commit': 'a'*40, 'id': 'sha256:' + 'a'*64}
        self.b = {'commit': 'b'*40, 'id': 'sha256:' + 'b'*64}
        self.state = {'current': self.a, 'previous': None}
        r.record(r.STATE, self.state)
        r.write(r.OVERRIDE, r.override(self.a))

    @patch('rollout.configparser.ConfigParser')
    def test_backup_requires_verified_receipt(self, config):
        config.return_value.__getitem__.return_value = {'schedule': 'hourly'}
        key = 'or3/v1/20261213T080000Z-' + 'c'*64 + '.tar.zst.age'
        marker = r.BACKUP / 'success'
        marker.write_text(key)
        with self.assertRaises(RuntimeError):
            r.backup()
        (r.BACKUP / Path(key).name).touch()
        self.assertEqual(r.backup(), key)
        (r.BACKUP / 'failed').touch()
        with self.assertRaises(RuntimeError):
            r.backup()
        (r.BACKUP / 'failed').unlink()
        os.utime(marker, (time.time()-2400,)*2)
        self.assertEqual(r.backup(), key)
        with self.assertRaises(RuntimeError):
            r.backup(full=True)
        os.utime(marker, (time.time()-8000,)*2)
        with self.assertRaises(RuntimeError):
            r.backup()

    @patch('rollout.image')
    @patch('rollout.probe', side_effect=RuntimeError('edge unavailable'))
    @patch('rollout.switch')
    def test_probe_fails_before_switch(self, switch, *_):
        with self.assertRaisesRegex(RuntimeError, 'edge unavailable'):
            r.activate(self.state, self.b, 'deploy')
        switch.assert_not_called()
        self.assertFalse(r.PENDING.exists())

    @patch.object(Path, 'is_mount', return_value=True)
    def test_busy_full_release_lock_blocks_ui_deployment(self, _):
        self.addCleanup(os.chdir, os.getcwd())
        self.addCleanup(os.umask, os.umask(0o077))
        with r.RELEASE_LOCK.open('a') as lock:
            r.fcntl.flock(lock, r.fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                r.main('deploy', self.a['id'], self.b['commit'], self.b['id'])

    @patch('rollout.backup', side_effect=RuntimeError('backup stale'))
    @patch('rollout.archive', side_effect=RuntimeError('no cache space'))
    @patch('rollout.run')
    @patch('rollout.switch', return_value='entry.js')
    @patch('rollout.image')
    @patch.object(Path, 'is_mount', return_value=True)
    def test_rollback_without_backup_or_cache(self, _, image, switch, run, archive, backup):
        run.side_effect = lambda *a: 'ui.yaml' if a[0] == 'systemctl' else self.a['id']
        r.record(r.STATE, {'current':self.a, 'previous':self.b})
        self.addCleanup(os.chdir, os.getcwd())
        self.addCleanup(os.umask, os.umask(0o077))
        with self.assertRaisesRegex(RuntimeError, 'backup stale'):
            r.main('promote', self.a['id'], self.b['commit'], self.b['id'])
        with self.assertRaisesRegex(RuntimeError, 'targets changed'):
            r.main('rollback', self.a['id'], self.a['id'])
        r.main('rollback', self.a['id'], self.b['id'])
        archive.assert_not_called()
        backup.assert_called_once()
        switch.assert_called_once_with(self.b, restoring=True)
        self.assertEqual(json.loads(r.STATE.read_text())['current'], self.b)

    @patch('rollout.running')
    @patch('rollout.check_origin')
    def test_edge_outage_after_restoring(self, check, _):
        check.side_effect = [('entry.js', set()), RuntimeError('edge down')]
        self.assertEqual(r.probe(self.a, restoring=True), 'private-only: entry.js')
        check.side_effect = RuntimeError('local failure')
        with self.assertRaisesRegex(RuntimeError, 'local failure'):
            r.probe(self.a, restoring=True)

    @patch('rollout.candidate')
    @patch('rollout.get')
    def test_candidate_metadata_and_entry(self, get, candidate):
        candidate.return_value = ['new', r.hashlib.sha256(b'js').hexdigest()]
        html = b'<script src="/_nuxt/abcdefgh.js"></script><script>window.app={buildId:"new"}</script>'
        for manifest, body, mime, reason in [
            ('old', b'js', b'text/javascript', 'another build'),
            ('new', b'<html>', b'text/html', 'Invalid entry'),
            ('new', b'old', b'text/javascript', 'Invalid entry'),
            ('new', b'js', b'application/javascript', None),
        ]:
            get.side_effect = [(b'{"status":"ok"}', b''), (html,b'text/html'),
                               (json.dumps({'id':manifest}),b''), (body,mime)]
            if reason:
                with self.assertRaisesRegex(RuntimeError, reason):
                    r.check_origin('http://localhost', 'ui=1')
            else:
                self.assertEqual(r.check_origin('http://localhost', 'ui=1')[0], '/_nuxt/abcdefgh.js')

    @patch('rollout.subprocess.run')
    def test_curl_rejects_redirects_and_errors(self, run):
        for status in [b'301', b'403', b'500']:
            run.return_value.stdout = b'body\n'+status+b'\ntext/plain'
            with self.assertRaisesRegex(RuntimeError, 'Unexpected HTTP status'):
                r.get('https://example.invalid/')
        run.return_value.stdout = b'js\n\n200\ntext/javascript; charset=utf-8'
        self.assertEqual(r.get('https://example.invalid/'), (b'js\n', b'text/javascript'))
        self.assertNotIn('-L', run.call_args.args[0])

    @patch('rollout.probe')
    @patch('rollout.image')
    @patch('rollout.archive')
    @patch('rollout.switch')
    def test_failed_restore_requires_recovery(self, switch, *_):
        switch.side_effect = [RuntimeError('bad health'), RuntimeError('restore'), 'asset.js']
        with self.assertRaisesRegex(RuntimeError, 'restore'):
            r.activate(self.state, self.b, 'deploy')
        with self.assertRaisesRegex(RuntimeError, 'Interrupted'):
            r.status()
        r.recover()
        self.assertFalse(r.PENDING.exists())
        self.assertEqual(json.loads(r.STATE.read_text()), self.state)
        self.assertEqual([c.args[0] for c in switch.call_args_list], [self.b, self.a, self.a])

    @patch('rollout.image')
    @patch('rollout.run')
    def test_unhealthy_rollback_still_checks_id(self, run, _):
        run.return_value = self.a['id']
        with self.assertRaises(RuntimeError):
            r.status()
        self.assertEqual(r.status(allow_unhealthy=True), self.state)
        run.return_value = self.b['id']
        with self.assertRaises(RuntimeError):
            r.status(allow_unhealthy=True)

    @patch('rollout.status')
    @patch('rollout.image')
    @patch('rollout.run')
    def test_only_old_unprotected_ui_tags_pruned(self, run, image, status):
        run.side_effect = lambda *args: self.a['id'] if args[1] == 'inspect' else 'available'
        status.return_value = {'current': self.b, 'previous': self.a}
        for letter in 'abcdef':
            target = {'commit': letter*40, 'id': 'sha256:' + letter*64}
            r.receipt('deploy', None, target, 'asset.js')
        r.prune()
        image.assert_called_once_with('c'*40, 'sha256:'+'c'*64)
        run.assert_called_with('docker', 'image', 'rm', r.tag('c'*40))


if __name__ == '__main__':
    unittest.main()
