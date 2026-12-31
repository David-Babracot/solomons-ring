"""Installs the Git hooks of this repository: the privacy check before each commit, on each
commit message, and before each push (the history must start at `.github/history-root`, and every
pushed commit is checked; tools/privacy_check.py), and sets the repository's own author to GitHub's noreply
address of the publishing account, so no other address on this PC can reach a commit.

Usage: uv run python -X utf8 tools/install_hooks.py [--author "<name>" "<noreply address>"]
"""
from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOOKS = ROOT / '.git' / 'hooks'
# uv runs Python where it is not on PATH (this repository's own tools use it).
PY = 'uv run --no-project python -X utf8' if shutil.which('uv') else 'python -X utf8'

HOOK = {
    'pre-commit': f'#!/bin/sh\n# Installed by tools/install_hooks.py\nexec {PY} tools/privacy_check.py --staged\n',
    'commit-msg': f'#!/bin/sh\n# Installed by tools/install_hooks.py\nexec {PY} tools/privacy_check.py --message "$1"\n',
    # Git passes the pushed refs on stdin: the root of each, and every new commit, are checked.
    'pre-push': f'#!/bin/sh\n# Installed by tools/install_hooks.py\nexec {PY} tools/privacy_check.py --pre-push\n',
}


def main(argv: list[str]) -> int:
    if not HOOKS.is_dir():
        print('not a Git repository with a .git folder')
        return 1
    for name, text in HOOK.items():
        path = HOOKS / name
        path.write_text(text, encoding='utf-8', newline='\n')
        # Git skips a hook that is not executable (macOS, Linux).
        path.chmod(0o755)
        print(f'hook {name} installed')
    if argv[:1] == ['--author'] and len(argv) == 3:
        name, address = argv[1], argv[2]
        if not address.endswith('@users.noreply.github.com'):
            print('the author address must be a GitHub noreply address')
            return 1
        subprocess.run(['git', '-C', str(ROOT), 'config', 'user.name', name], check=True)
        subprocess.run(['git', '-C', str(ROOT), 'config', 'user.email', address], check=True)
        print('author set for this repository')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
