"""Privacy check of the repository: nothing personal or secret may be committed or pushed.

It runs as a Git pre-commit and commit-msg hook on the developer's PC (`tools/install_hooks.py`)
and in GitHub Actions on every push (`.github/workflows/ci.yml`). It refuses:

- user folders in paths (`C:\\Users\\<name>\\`, `/home/<name>/`), except placeholders such as
  `<user>`;
- e-mail addresses, except GitHub's noreply addresses and example domains;
- token patterns (GitHub, OpenAI-style `sk-`, Slack, AWS, private keys);
- files that hold local state: logs, databases, models, the core's token, a real settings file;
- the words of a private list kept OUTSIDE the repository (for example the developer's Windows
  user name), so the list itself is never published. The list is read from the file named by
  `SOLOMONS_RING_PRIVATE_WORDS`, else `%LOCALAPPDATA%\\solomons-ring-dev\\private-words.txt`
  (one word per line, `#` for comments). Binaries are searched for these words too: a program
  built on a PC keeps paths of that PC.

A line may carry `privacy-check: allow` to accept a reviewed exception on that line.

Usage:
  python tools/privacy_check.py            every tracked file (CI)
  python tools/privacy_check.py --staged   the files staged for the next commit (pre-commit hook)
  python tools/privacy_check.py --message <file>   a commit message (commit-msg hook)
  python tools/privacy_check.py --files <path>...  files outside Git (a relay just built)
Exit code 0: clean; 1: findings (printed without the secret values).
"""
from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath

ALLOW_MARK = 'privacy-check: allow'
PLACEHOLDER_USERS = {'<user>', '<name>', 'user', 'username', 'x', 'you', 'public', 'default', 'runneradmin', '%username%', '$env:username'}

USER_PATH = re.compile(r'(?i)(?:[a-z]:(?:\\\\|\\|/)users(?:\\\\|\\|/)|/home/|/Users/)([^\\/\s"\'`<>|:*?()]+|<[^>]+>)')  # privacy-check: allow
# A domain ends in letters: `user:pw@127.0.0.1` in a URL is no address.
EMAIL = re.compile(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b')
EMAIL_OK = re.compile(r'(?i)(@users\.noreply\.github\.com$|^noreply@anthropic\.com$|@example\.(com|org|net)$|\.(invalid|test|localhost|example)$|^git@github\.com$)')


def placeholder(name: str) -> bool:
    """`<user>`, `<you>`, a one- or two-letter name in a test, or a known generic name."""
    return name.startswith('<') or len(name) <= 2 or name.lower() in PLACEHOLDER_USERS
TOKENS = [
    ('GitHub token', re.compile(r'\bgh[pousr]_[A-Za-z0-9]{20,}')),
    ('GitHub fine-grained token', re.compile(r'\bgithub_pat_[A-Za-z0-9_]{20,}')),
    ('API key (sk-)', re.compile(r'\bsk-[A-Za-z0-9_-]{20,}')),
    ('Slack token', re.compile(r'\bxox[abprs]-[A-Za-z0-9-]{10,}')),
    ('AWS key', re.compile(r'\bAKIA[0-9A-Z]{16}\b')),
    ('private key', re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----')),
]
FORBIDDEN_NAMES = re.compile(r'(?i)(^|/)(core\.token|settings\.json|settings\.last-good\.json|relay\.json|plamo\.pid|\.env)$')
FORBIDDEN_EXT = re.compile(r'(?i)\.(log|sqlite|sqlite-wal|sqlite-shm|db|gguf|safetensors|bundle|pem|key|pfx)$')
BINARY_EXT = re.compile(r'(?i)\.(exe|dll|png|jpg|jpeg|webp|gif|ico|woff2?|pdf|zip)$')


def private_words() -> list[str]:
    name = os.environ.get('SOLOMONS_RING_PRIVATE_WORDS')
    if not name:
        base = os.environ.get('LOCALAPPDATA')
        name = str(Path(base) / 'solomons-ring-dev' / 'private-words.txt') if base else ''
    if not name or not Path(name).is_file():
        return []
    words = []
    for line in Path(name).read_text(encoding='utf-8').splitlines():
        w = line.strip()
        if w and not w.startswith('#'):
            words.append(w.lower())
    return words


def git(*args: str) -> bytes:
    return subprocess.run(['git', *args], capture_output=True, check=True).stdout


def files(staged: bool) -> list[tuple[str, bytes]]:
    if staged:
        names = [n for n in git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z').decode('utf-8').split('\0') if n]
        return [(n, git('show', f':{n}')) for n in names]
    names = [n for n in git('ls-files', '-z').decode('utf-8').split('\0') if n]
    return [(n, Path(n).read_bytes()) for n in names if Path(n).is_file()]


def check_text(where: str, text: str, words: list[str], findings: list[str]) -> None:
    for no, line in enumerate(text.splitlines(), 1):
        if ALLOW_MARK in line:
            continue
        at = f'{where}:{no}'
        for m in USER_PATH.finditer(line):
            if not placeholder(m.group(1)):
                findings.append(f'{at}: a user folder in a path (use <user>)')
        for m in EMAIL.finditer(line):
            if not EMAIL_OK.search(m.group(0)):
                findings.append(f'{at}: an e-mail address')
        for name, rx in TOKENS:
            if rx.search(line):
                findings.append(f'{at}: something like a {name}')
        low = line.lower()
        for i, w in enumerate(words):
            if w in low:
                findings.append(f'{at}: word {i + 1} of the private list')


def check_file(name: str, data: bytes, words: list[str], findings: list[str]) -> None:
    posix = PurePosixPath(name.replace('\\', '/')).as_posix()
    if FORBIDDEN_NAMES.search(posix) or FORBIDDEN_EXT.search(posix):
        findings.append(f'{name}: a file of local state (logs, databases, models, tokens, real settings) must not be committed')
        return
    if BINARY_EXT.search(posix) or b'\0' in data[:8192]:
        low = data.lower()
        for i, w in enumerate(words):
            if w.encode('utf-8') in low:
                findings.append(f'{name}: binary file holds word {i + 1} of the private list (build it in GitHub Actions)')
        # A program keeps paths of the PC that built it (Rust: the Cargo folder); only the build
        # machine's generic account may appear. This works in CI too, without the private list.
        users = {m.group(1) for m in USER_PATH.finditer(data.decode('latin-1')) if not placeholder(m.group(1))}
        if users:
            findings.append(f'{name}: binary file holds {len(users)} user folder(s) of the PC that built it (build it in GitHub Actions)')
        return
    check_text(name, data.decode('utf-8', errors='replace'), words, findings)


def main(argv: list[str]) -> int:
    words = private_words()
    findings: list[str] = []
    if argv[:1] == ['--message'] and len(argv) == 2:
        check_text('commit message', Path(argv[1]).read_text(encoding='utf-8', errors='replace'), words, findings)
    elif argv[:1] == ['--files']:
        # Files that are not in Git yet, for example a relay that a workflow has just built.
        for name in argv[1:]:
            check_file(name, Path(name).read_bytes(), words, findings)
    else:
        for name, data in files(staged=argv[:1] == ['--staged']):
            check_file(name, data, words, findings)
    if findings:
        print('privacy check: refused', file=sys.stderr)
        for f in findings:
            print(f'  {f}', file=sys.stderr)
        print(f"  Fix the lines, or mark a reviewed exception with '{ALLOW_MARK}'.", file=sys.stderr)
        return 1
    print(f'privacy check: ok ({len(words)} private words)')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
