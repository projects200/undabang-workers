import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

from repair.deploy import deploy_args, deployed_version
from repair.snapshots import REQUIRED, unpack


class DeploymentTests(unittest.TestCase):
    def test_only_expected_push_may_target_each_stage(self):
        for branch, stage in [('main', 'prod'), ('develop', 'dev')]:
            variables = {'WORKERS_CI': '1', 'WORKERS_CI_BRANCH': branch, 'WORKERS_CI_COMMIT_SHA': 'f' * 40}
            args = deploy_args(stage, variables)
            self.assertEqual(args[args.index('--env') + 1], stage)
            for change in ({'WORKERS_CI_BRANCH': 'develop' if branch == 'main' else 'main'},
                           {'WORKERS_CI_BRANCH': 'feature/no-deploy'}, {'WORKERS_CI_COMMIT_SHA': ''}):
                with self.assertRaises(ValueError):
                    deploy_args(stage, {**variables, **change})
        with self.assertRaises(ValueError):
            deploy_args('prod', {'WORKERS_CI': '1'})

    def test_rejects_misdirected_or_ambiguous_worker_release(self):
        receipt = {'type': 'deploy', 'worker_name': 'undabang-dev', 'version_id': '12345678-1234-4567-89ab-123456789012'}
        line = json.dumps(receipt)
        with self.assertRaises(ValueError):
            deployed_version('prod', line)
        with self.assertRaises(ValueError):
            deployed_version('dev', line + '\n' + line)
        with self.assertRaises(ValueError):
            deployed_version('dev', json.dumps({**receipt, 'version_id': '../other'}))

    def test_snapshot_never_overwrites_executor_or_escapes_release(self):
        def package(extra, symlink=False):
            output = io.BytesIO()
            with tarfile.open(fileobj=output, mode='w:gz') as archive:
                for path in [*sorted(REQUIRED), extra]:
                    entry = tarfile.TarInfo(path)
                    if symlink and path == extra:
                        entry.type = tarfile.SYMTYPE
                        entry.linkname = '../executor.py'
                    archive.addfile(entry)
            return output.getvalue()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for index, (name, symlink) in enumerate([('../executor.py', False), ('repair/frames.mjs', False),
                    ('src/index.ts', False), ('src/feeds.ts', True), ('tests/incident.test.ts', False)]):
                target = root / str(index)
                target.mkdir()
                with self.assertRaises(ValueError):
                    unpack(package(name, symlink), target)
            self.assertFalse((root / 'executor.py').exists())


if __name__ == '__main__':
    unittest.main()
