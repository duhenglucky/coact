#!/usr/bin/env python3
"""Repair this project's saved Codex paths; run --apply after quitting the desktop app."""
from pathlib import Path
from datetime import datetime
import argparse
import json
import os
import re
import sqlite3
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--apply', action='store_true')
args = parser.parse_args()
root = Path(__file__).resolve().parent.parent
old = str(root.parent / 'collaboration')
new = str(root)
state_path = Path.home() / '.codex' / '.codex-global-state.json'
state = json.loads(state_path.read_text())
atom = state.get('electron-persisted-atom-state', {})
fields = [k for k in atom if k == 'recent-workspace-files-v3' or k.startswith('thread-tab-routes-v1:')]
count = sum(json.dumps(atom[k]).count(old) for k in fields)
print(json.dumps({'stale_ui_path_occurrences': count, 'target': new, 'mode': 'apply' if args.apply else 'check'}))
if not args.apply:
    raise SystemExit(0)
for name in ['ChatGPT', 'Codex']:
    if subprocess.run(['/usr/bin/pgrep', '-x', name], capture_output=True).returncode == 0:
        raise SystemExit('Quit the desktop app first: it keeps these fields in memory and would write the old paths back.')
data_dir = Path(os.environ.get('COACT_DATA_DIR') or Path.home() / 'Library' / 'Application Support' / 'Coact')
backup = data_dir / 'path-migrations' / datetime.now().strftime('%Y%m%d-%H%M%S')
backup.mkdir(parents=True, mode=0o700)
def private_write(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as file:
        file.write(data)
# Save only the routing fields this migration edits. Unrelated app state can contain session credentials.
routes = {field: atom[field] for field in fields if old in json.dumps(atom[field])}
private_write(backup / 'workspace-routing.before.json', (json.dumps(routes) + '\n').encode())
pattern = re.compile(re.escape(old) + r'(?![A-Za-z0-9_.-])')
def migrate(value):
    if isinstance(value, str):
        return pattern.sub(new, value)
    if isinstance(value, list):
        return [migrate(item) for item in value]
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            key, item = migrate(key), migrate(item)
            if key in result:
                if result[key] == item:
                    continue
                if isinstance(item, dict) and 'updatedAt' in item and {k: v for k, v in item.items() if k != 'updatedAt'} == {k: v for k, v in result[key].items() if k != 'updatedAt'}:
                    item = max([item, result[key]], key=lambda x: x['updatedAt'])
                else:
                    raise RuntimeError('Conflicting state entries; backup preserved, no overwrite')
            result[key] = item
        return result
    return value
for field in fields:
    atom[field] = migrate(atom[field])
temp = state_path.with_suffix('.coact.tmp')
private_write(temp, (json.dumps(state, ensure_ascii=False, separators=(',', ':')) + '\n').encode())
os.replace(temp, state_path)
conn = sqlite3.connect(Path.home() / '.codex' / 'state_5.sqlite')
rows = conn.execute('SELECT id,cwd FROM threads WHERE cwd=? OR cwd LIKE ?', (old, old + '/%')).fetchall()
private_write(backup / 'thread-cwd.before.json', (json.dumps(rows) + '\n').encode())
with conn:
    for thread, cwd in rows:
        conn.execute('UPDATE threads SET cwd=? WHERE id=? AND cwd=?', (new + cwd[len(old):], thread, cwd))
conn.close()
print(json.dumps({'updated_ui_path_occurrences': count, 'updated_threads': len(rows), 'backup': str(backup)}))
