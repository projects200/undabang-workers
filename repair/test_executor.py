import io
import os
from pathlib import Path
import tarfile
import tempfile
import unittest

if __package__:
    from . import executor as ex
else:
    import executor as ex


JOB = {
    'id': 'a' * 64, 'stage': 'prod', 'method': 'GET', 'route': '/api/v1/exercises/:exerciseId',
    'kind': 'RangeError', 'version': '12345678-1234-4567-89ab-123456789012',
    'lease': 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'count': 3, 'deadline': 1800000000000,
    'frames': [{'path': 'src/exercises-score.ts', 'line': 6, 'column': 3}],
}


class ExecutorTests(unittest.TestCase):
    @unittest.skipUnless(os.name == 'posix', 'POSIX cron file permissions')
    def test_token_must_be_private_regular_file_not_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'dev.token'
            path.write_bytes(b'a' * 64 + b'\n')
            path.chmod(0o640)
            with self.assertRaises(ex.Rejected):
                ex.read_token(path)
            path.chmod(0o600)
            alias = path.with_name('prod.token')
            alias.symlink_to(path)
            with self.assertRaises(OSError):
                ex.read_token(alias)

    def test_rejects_cross_stage_lease_and_untrusted_diagnostics(self):
        for change in ({'stage': 'dev'}, {'version': '../another-release'}, {'lease': JOB['id']},
                       {'route': '/api/v1/members?name=private'}, {'method': 'USER-DATA'},
                       {'kind': 'TypeError: private'}, {'message': 'private'},
                       {'frames': [dict(JOB['frames'][0], path='src/../private/dev.token')]},
                       {'frames': [dict(JOB['frames'][0], line=True)]}):
            with self.subTest(change=change), self.assertRaises(ex.Rejected):
                ex.validate_job(dict(JOB, **change), 'prod')

    def test_snapshot_excludes_secrets_even_inside_an_approved_module(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / 'src').mkdir()
            (root / 'src/auth.ts').write_text('export const auth = true\n')
            (root / 'src/feeds.ts').write_text('const key = env.FIREBASE_SERVICE_ACCOUNT\n')
            (root / 'src/timers.ts').write_text('const timer = 0\n')
            frames = [dict(JOB['frames'][0], path=f'src/{name}.ts') for name in ('auth', 'feeds', 'timers')]
            sources, _, locations = ex.context(root, frames)
            self.assertEqual(sources, {'src/timers.ts': 'const timer = 0\n'})
            self.assertEqual(locations, [frames[-1]])
            (root / 'tests').mkdir()
            (root / ex.INCIDENT).write_text('existing regression\n')
            with self.assertRaises(ex.Rejected):
                ex.context(root, frames)

    def test_offline_timestamp_case_produces_only_source_and_new_test(self):
        ex.validate_job(JOB, 'prod')
        answer = ex.smoke_case()
        sources = {JOB['frames'][0]['path']: answer['edits'][0]['old']}
        files = ex.overlay(sources, answer)
        with tarfile.open(fileobj=io.BytesIO(ex.archive(files))) as archive:
            self.assertEqual(set(archive.getnames()), {'src/exercises-score.ts', ex.INCIDENT})
            self.assertTrue(all(f.isfile() for f in archive))
            self.assertEqual(archive.extractfile(ex.INCIDENT).read().decode(), files[ex.INCIDENT])
        self.assertIn(b'--- /dev/null\n+++ b/tests/incident.test.ts\n', ex.patch(sources, files))

    def test_stale_ambiguous_overlapping_or_unsafe_edits_cannot_be_verified(self):
        answer = ex.smoke_case()
        edit = answer['edits'][0]
        source = edit['old']
        for changes, original in (([edit], 'stale\n'), ([edit], source * 2), ([edit, edit], source),
                                  ([dict(edit, path='src/auth.ts')], source),
                                  ([dict(edit, path='src/../tests/helpers.ts')], source),
                                  ([dict(edit, new="  return process.env.SECRET\n")], source),
                                  ([dict(edit, new="  return await import('node:fs')\n")], source)):
            with self.subTest(edits=changes), self.assertRaises(ex.Rejected):
                ex.overlay({changes[0]['path']: original}, dict(answer, edits=changes))

    def test_regression_cannot_escape_imports_skip_or_use_wall_clock(self):
        test = ex.smoke_case()['test']
        for old, new in (('../src/exercises-score', '../src/auth'), ('test(', 'test.skip('),
                         ('expect(', 'process.exit(0); expect('), ('nextDay(', 'Date.now(')):
            with self.subTest(new=new), self.assertRaises(ex.Rejected):
                ex.regression(test.replace(old, new), {'src/exercises-score.ts'})

    def test_loader_and_runtime_failures_do_not_count_as_red(self):
        for error in ('SyntaxError: Unexpected token', 'error: Cannot find module', 'TypeError: undefined'):
            output = f'''tests/incident.test.ts:
{error}
    at /tmp/work/tests/incident.test.ts:4:3
(fail) incident

 0 pass
 1 fail
 1 expect() calls
Ran 1 test across 1 file. [8.00ms]
'''
            with self.subTest(error=error), self.assertRaises(ex.Rejected):
                ex.evidence('red', 1, output.encode())


if __name__ == '__main__':
    unittest.main()
