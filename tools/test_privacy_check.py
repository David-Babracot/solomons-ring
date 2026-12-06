"""Tests of tools/privacy_check.py with synthetic data only. Usage: python tools/test_privacy_check.py"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import privacy_check as pc  # noqa: E402

FAILS = []


def expect(name: str, text: str, kinds: list[str], words: list[str] | None = None, file: str = 'a.md', data: bytes | None = None) -> None:
    found: list[str] = []
    if data is None:
        pc.check_file(file, text.encode('utf-8'), words or [], found)
    else:
        pc.check_file(file, data, words or [], found)
    ok = len(found) == len(kinds) and all(k in f for k, f in zip(kinds, found))
    print(('ok   ' if ok else 'FAIL ') + name + ('' if ok else f': {found}'))
    if not ok:
        FAILS.append(name)


U = 'C:' + '\\Users\\'  # built here, so this file holds no such path itself
expect('user folder in a Windows path', f'see {U}alice\\notes', ['user folder'])  # synthetic test data; privacy-check: allow
expect('user folder with forward slashes', 'C:/Users/alice/x', ['user folder'])  # synthetic test data; privacy-check: allow
expect('escaped JSON path', '{"p": "C:\\\\Users\\\\alice\\\\x"}', ['user folder'])  # synthetic test data; privacy-check: allow
expect('home folder', '/home/alice/x', ['user folder'])  # synthetic test data; privacy-check: allow
expect('placeholders pass', f'{U}<user>\\x and {U}<you>\\y and /home/u/a.md and {U}runneradmin\\.cargo', [])
expect('an e-mail address', 'mail ' + 'alice' + '@' + 'mail.example-domain.de', ['e-mail'])  # synthetic test data; privacy-check: allow
expect('noreply and example addresses pass', '123+bob@users.noreply.github.com noreply@anthropic.com a@example.com b@x.invalid', [])  # synthetic test data; privacy-check: allow
expect('a URL with a password is no address', 'http://user:pw@127.0.0.1:1/v1', [])
expect('a GitHub token', 'token gh' + 'p_' + 'a' * 30, ['GitHub token'])
expect('an sk- key', 'key s' + 'k-' + 'b' * 30, ['sk-'])
expect('a private key', '-----BEGIN ' + 'RSA PRIVATE KEY-----', ['private key'])
expect('a private word, any case', 'made by AlIcE', ['private list'], words=['alice'])  # synthetic test data; privacy-check: allow
expect('the allow mark', f'{U}alice\\x  # privacy-check: allow', [])
expect('a log file', '', ['local state'], file='relay/run/relay.log')
expect('a real settings file', '{}', ['local state'], file='settings.json')
expect('example settings pass', '{}', [], file='core/settings.example.json')
expect('the core token', 'x', ['local state'], file='data/core.token')
expect('a binary with a private word and its folder', '', ['private list', 'user folder'], words=['alice'], file='relay/dist/x.exe', data=b'MZ\0\0' + b'C:\\Users\\Alice\\.cargo')  # synthetic test data; privacy-check: allow
expect('a binary built on another PC (no word list, as in CI)', '', ['user folder'], file='relay/dist/x.exe', data=b'MZ\0\0' + b'C:\\Users\\Bob\\.cargo')  # synthetic test data; privacy-check: allow
expect('a binary without one', '', [], words=['alice'], file='relay/dist/x.exe', data=b'MZ\0\0' + b'C:\\Users\\runneradmin\\.cargo')  # synthetic test data; privacy-check: allow

print(f'\n{len(FAILS)} failed' if FAILS else '\nall passed')
sys.exit(1 if FAILS else 0)
