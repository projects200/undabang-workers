"""Package the exact Wrangler release. Only a local operator can install host tooling."""

import argparse
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile


ROOT = Path(__file__).resolve().parent.parent
DEST = 'relocations/undabang/repair'


def release_archive(source_map: Path, *, bootstrap=False) -> bytes:
    mapping = json.loads(source_map.read_bytes())
    sources = {}
    for name, body in zip(mapping['sources'], mapping['sourcesContent'], strict=True):
        match = re.fullmatch(r'(?:\.\.?/)*(src/[a-z-]+\.ts)', name.replace('\\', '/'))
        if match:
            sources[match[1]] = body.replace('\r\n', '\n')
    if not {'src/index.ts', 'src/repairs.ts', 'src/exercises-score.ts'} <= sources.keys():
        raise ValueError('Missing application sources in deployment map')
    payload = io.BytesIO()
    patterns = ['src/*.ts', 'tests/*.ts', 'migrations/*.sql', 'package.json', 'bun.lock', 'tsconfig.json']
    if bootstrap:
        patterns.extend(['repair/Verifier.Dockerfile', 'repair/frames.mjs', 'repair/*.py'])
    with tarfile.open(fileobj=payload, mode='w:gz', compresslevel=2) as archive:
        for pattern in patterns:
            for source in sorted(ROOT.glob(pattern)):
                if not source.is_file() or source.is_symlink():
                    raise ValueError('Not a regular source file')
                name = source.relative_to(ROOT).as_posix()
                text = source.read_text(encoding='utf-8')
                if name.startswith('src/') and text != sources.get(name):
                    raise ValueError('Deployment and source snapshot differ: ' + name)
                data = text.encode()
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                entry.mode = 0o444
                archive.addfile(entry, io.BytesIO(data))
        archive.add(source_map, arcname='index.js.map', recursive=False)
    return payload.getvalue()


def install(version: str, source_map: Path):
    if not re.fullmatch('[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}', version):
        raise ValueError('Invalid version ID')
    cmd = f'''set -eu
umask 077
mkdir -p {DEST}/private {DEST}/releases
cd {DEST}
exec 9>private/executor.lock
flock -w 600 9
version={version}
test ! -e "releases/$version"
tmp=$(mktemp -d releases/.install.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
tar xzf - -C "$tmp" --no-same-owner
chmod 644 "$tmp/index.js.map"
docker build --load --quiet -t "undabang-verifier:$version" -f "$tmp/repair/Verifier.Dockerfile" "$tmp"
mv "$tmp" "releases/$version"
for src in executor.py frames.py test_executor.py snapshots.py Verifier.Dockerfile frames.mjs; do
  install -m 600 "releases/$version/repair/$src" ".$src.tmp"
  mv -f ".$src.tmp" "$src"
done'''
    subprocess.run(['ssh', '-o', 'BatchMode=yes', 'rocky-desktop', cmd],
                   input=release_archive(source_map, bootstrap=True), check=True, timeout=900)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('version')
    parser.add_argument('source_map', type=Path)
    args = parser.parse_args()
    install(args.version, args.source_map)
