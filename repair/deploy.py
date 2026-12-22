"""Deploy one environment from Workers Builds and retain the exact verifier inputs."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from .install import ROOT, release_archive

BRANCHES = {'main': 'prod', 'develop': 'dev'}
WRANGLER = ['node', 'node_modules/wrangler/bin/wrangler.js']


def deploy_args(stage, env):
    branch = env.get('WORKERS_CI_BRANCH')
    sha = env.get('WORKERS_CI_COMMIT_SHA', '')
    if env.get('WORKERS_CI') or branch:
        if BRANCHES.get(branch) != stage or not re.fullmatch('[0-9a-f]{40}', sha):
            raise ValueError('Unexpected deployment branch or missing commit SHA')
    args = ['deploy', '--env', stage, '--outdir', f'dist/{stage}']
    if sha:
        args += ['--tag', sha]
    return args


def deployed_version(stage, output):
    records = [json.loads(line) for line in output.splitlines() if line.strip()]
    deployed = [r for r in records if r['type'] == 'deploy']
    if len(deployed) != 1 or deployed[0]['worker_name'] != f'undabang-{stage}':
        raise ValueError('Deployment did not target the expected Worker')
    version = deployed[0]['version_id']
    if not re.fullmatch('[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}', version):
        raise ValueError('Invalid Worker version')
    return version


def publish(stage):
    args = deploy_args(stage, os.environ)
    with tempfile.TemporaryDirectory() as tmp:
        output = Path(tmp) / 'deploy.ndjson'
        subprocess.run([*WRANGLER, *args], cwd=ROOT, check=True,
                       env={**os.environ, 'WRANGLER_OUTPUT_FILE_PATH': str(output)})
        version = deployed_version(stage, output.read_text(encoding='utf-8'))
        payload = release_archive(ROOT / 'dist' / stage / 'index.js.map')
        subprocess.run([*WRANGLER, 'r2', 'object', 'put',
                        f'undabang-{stage}-media/repair/releases/{version}.tar.gz',
                        '--env', stage, '--remote', '--force', '--pipe', '--content-type', 'application/gzip'],
                       cwd=ROOT, input=payload, check=True)
    subprocess.run(['bun', 'scripts/smoke.ts', stage], cwd=ROOT, check=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('stage', choices=BRANCHES.values())
    publish(parser.parse_args().stage)
