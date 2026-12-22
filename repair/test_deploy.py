import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

from repair.deploy import deploy_args, deployed_version
from repair.snapshots import REQUIRED, unpack


class DeploymentTests(unittest.TestCase):
    def test_only_main_may_publish_to_the_single_worker(self):
        variables = {'WORKERS_CI': '1', 'WORKERS_CI_BRANCH': 'main', 'WORKERS_CI_COMMIT_SHA': 'f' * 40}
        args = deploy_args(variables)
        self.assertEqual(args[args.index('--tag') + 1], variables['WORKERS_CI_COMMIT_SHA'])
        for change in ({'WORKERS_CI_BRANCH': 'develop'}, {'WORKERS_CI_BRANCH': 'feature/login'},
                       {'WORKERS_CI_COMMIT_SHA': ''}, {'WORKERS_CI_BRANCH': ''}):
            with self.assertRaises(ValueError):
                deploy_args({**variables, **change})

    def test_rejects_misdirected_or_ambiguous_worker_release(self):
        receipt = {'type': 'deploy', 'worker_name': 'undabang-dev', 'version_id': '12345678-1234-4567-89ab-123456789012'}
        line = json.dumps(receipt)
        with self.assertRaises(ValueError):
            deployed_version(line)
        receipt['worker_name'] = 'undabang-prod'
        line = json.dumps(receipt)
        with self.assertRaises(ValueError):
            deployed_version(line + '\n' + line)
        with self.assertRaises(ValueError):
            deployed_version(json.dumps({**receipt, 'version_id': '../other'}))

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
