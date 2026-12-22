"""Publish the main branch. Other branches use Cloudflare's isolated `wrangler preview`."""

import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from .install import ROOT, release_archive

WRANGLER = ['node', 'node_modules/wrangler/bin/wrangler.js']


def deploy_args(env):
    branch = env.get('WORKERS_CI_BRANCH')
    sha = env.get('WORKERS_CI_COMMIT_SHA', '')
    if (env.get('WORKERS_CI') or branch) and (branch != 'main' or not re.fullmatch('[0-9a-f]{40}', sha)):
        raise ValueError('Production deployment requires main and its commit SHA')
    args = ['deploy', '--outdir', 'dist/prod']
    if sha:
        args += ['--tag', sha]
    return args


def deployed_version(output):
    records = [json.loads(line) for line in output.splitlines() if line.strip()]
    deployed = [r for r in records if r['type'] == 'deploy']
    if len(deployed) != 1 or deployed[0]['worker_name'] != 'undabang-prod':
        raise ValueError('Deployment did not target undabang-prod')
    version = deployed[0]['version_id']
    if not re.fullmatch('[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}', version):
        raise ValueError('Invalid Worker version')
    return version


def publish():
    args = deploy_args(os.environ)
    with tempfile.TemporaryDirectory() as tmp:
        output = Path(tmp) / 'deploy.ndjson'
        subprocess.run([*WRANGLER, *args], cwd=ROOT, check=True,
                       env={**os.environ, 'WRANGLER_OUTPUT_FILE_PATH': str(output)})
        version = deployed_version(output.read_text(encoding='utf-8'))
        payload = release_archive(ROOT / 'dist/prod/index.js.map')
        subprocess.run([*WRANGLER, 'r2', 'object', 'put',
                        f'undabang-prod-media/repair/releases/{version}.tar.gz',
                        '--remote', '--force', '--pipe', '--content-type', 'application/gzip'],
                       cwd=ROOT, input=payload, check=True)
    subprocess.run(['bun', 'scripts/smoke.ts'], cwd=ROOT, check=True)


if __name__ == '__main__':
    publish()
