"""Acquire an immutable verifier snapshot on demand. Never install host tools from CI."""

import gzip
import http.client
import io
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile


ROOT = Path(__file__).resolve().parent
MAX_ARCHIVE = 4 * 1024 * 1024
MAX_CONTENT = 16 * 1024 * 1024
REQUIRED = {'package.json', 'bun.lock', 'tsconfig.json', 'src/index.ts', 'tests/helpers.ts', 'index.js.map'}
INPUT = re.compile(r'(?:src|tests)/[a-zA-Z0-9_-]+(?:\.test)?\.ts|migrations/[a-zA-Z0-9_-]+\.sql')


def unpack(data, directory):
    # Bound decompression, including tar metadata, before parsing archive entries.
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
        plain = stream.read(MAX_CONTENT + 1)
    if len(plain) > MAX_CONTENT:
        raise ValueError('Verifier snapshot is too large')
    names = set()
    with tarfile.open(fileobj=io.BytesIO(plain), mode='r:') as tar:
        for entry in tar:
            name = entry.name
            if (not entry.isreg() or entry.issparse() or entry.size < 0 or name in names
                    or len(names) >= 512 or name == 'tests/incident.test.ts'
                    or (name not in REQUIRED and not INPUT.fullmatch(name))):
                raise ValueError('Invalid verifier input')
            names.add(name)
            target = directory / name
            target.parent.mkdir(exist_ok=True)
            with tar.extractfile(entry) as source, target.open('xb') as dest:
                shutil.copyfileobj(source, dest)
            target.chmod(0o400)
    if not REQUIRED <= names:
        raise ValueError('Incomplete verifier snapshot')


def fetch_release(stage, version, token):
    if stage not in ('prod', 'dev') or not re.fullmatch('[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}', version):
        raise ValueError('Invalid release identifier')
    releases = ROOT / 'releases'
    destination = releases / version
    if destination.is_dir():
        return
    conn = http.client.HTTPSConnection(f'undabang-{stage}.pedogunu.workers.dev', timeout=30)
    try:
        conn.request('GET', '/_internal/repairs/release/' + version, headers={'Authorization': 'Bearer ' + token})
        response = conn.getresponse()
        if response.status != 200 or response.headers.get_content_type() != 'application/gzip':
            raise OSError('Worker release unavailable')
        data = response.read(MAX_ARCHIVE + 1)
        if len(data) > MAX_ARCHIVE:
            raise ValueError('Release exceeds limit')
    finally:
        conn.close()
    with tempfile.TemporaryDirectory(dir=releases) as tmp:
        directory = Path(tmp)
        unpack(data, directory)
        (directory / 'repair').mkdir()
        # The executor, Dockerfile and map resolver are controlled only by the host operator.
        shutil.copyfile(ROOT / 'frames.mjs', directory / 'repair' / 'frames.mjs')
        subprocess.run(['docker', 'build', '--quiet', '--load', '--file', str(ROOT / 'Verifier.Dockerfile'),
                        '--tag', 'undabang-verifier:' + version, tmp], check=True, timeout=240,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        directory.rename(destination)
