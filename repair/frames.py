"""Resolve only the approved release's code, never a newer deployment's source map."""

import json
from pathlib import Path
import re
import subprocess
import tempfile


def locate(release: Path, frames: list[dict]) -> list[dict]:
    version = release.name
    if not re.fullmatch('[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}', version):
        raise ValueError('Invalid version')
    with tempfile.TemporaryDirectory() as cwd:
        result = subprocess.run([
            'docker', '--config', cwd, 'run', '--pull=never', '--rm', '-i', '--network=none',
            '--user=1000:1000', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
            '--pids-limit=32', '--memory=256m', '--memory-swap=256m', '--cpus=1',
            '--entrypoint=/usr/bin/timeout', 'undabang-verifier:' + version,
            '12', '/usr/local/bin/node', '/app/frames.mjs',
        ], input=json.dumps(frames).encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
           check=True, env={'PATH': '/usr/local/bin:/usr/bin:/bin'}, timeout=25, cwd=cwd)
    positions = []
    for location in json.loads(result.stdout):
        if not re.fullmatch(r'src/[a-z-]+\.ts', location['path']):
            continue
        source = release / location['path']
        if source.resolve() != source or not source.is_file():
            continue
        lines = source.read_text(encoding='utf-8').splitlines()
        line, column = location['line'], location['column']
        if 0 < line <= len(lines) and 0 < column <= 1 + len(lines[line - 1].encode('utf-16-le')) // 2:
            positions.append(location)
    return positions
