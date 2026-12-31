"""Exports the stored translation pairs (English, translation) of the core to one JSON Lines file,
so that mistranslations can be analysed.

  uv run --no-project python -X utf8 tools/export_pairs.py --since 2026-01-31 --out <folder>/pairs.jsonl

A development tool for the owner of the data. The file holds text of chats and documents. On the
real data folder the script runs only in an interactive terminal, asks before it writes, and
refuses to run inside an agent. This prevents accidents; it is no security boundary. The terminal
shows paths, dates and numbers only, never text. Standard library only, no network.
"""
import argparse
import json
import os
import shutil
import sqlite3
import sys
from datetime import date, datetime, time, timedelta
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
AGENT_VARIABLES = ('CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'GEMINI_CLI', 'CURSOR_AGENT')
ONEDRIVE_VARIABLES = ('OneDrive', 'OneDriveConsumer', 'OneDriveCommercial')


class Refused(Exception):
    """A reason not to export; the message holds no text of the pairs."""


def standard_dir(env) -> Path:
    if os.name != 'nt' and not env.get('LOCALAPPDATA'):
        return Path(env.get('HOME') or Path.home()) / '.local' / 'share' / 'solomons-ring'
    local = env.get('LOCALAPPDATA') or str(Path(env.get('USERPROFILE') or '.') / 'AppData' / 'Local')
    return Path(local) / 'solomons-ring'


def real_dirs(env) -> list[Path]:
    """The folders that may hold real data: the standard one and the one of the environment."""
    dirs = [standard_dir(env)]
    if env.get('SOLOMONS_RING_DATA'):
        dirs.append(Path(env['SOLOMONS_RING_DATA']))
    return dirs


def same(a: Path, b: Path) -> bool:
    """The same folder by its identity on the disk: links, short names and letter case count."""
    try:
        return os.path.samefile(a, b)
    except OSError:
        return False


def inside(path: Path, folder: Path) -> bool:
    return any(same(p, folder) for p in (path, *path.parents))


def is_network(path: Path) -> bool:
    drive = path.drive.replace('/', '\\')
    if drive.startswith('\\\\'):
        return True
    if os.name == 'nt' and drive:
        import ctypes

        return ctypes.windll.kernel32.GetDriveTypeW(drive + '\\') == 4  # DRIVE_REMOTE
    return False


def check_output(out: Path, data: Path, env) -> Path:
    """The real output path, or Refused."""
    if is_network(out.absolute()):
        raise Refused('the output path is on the network; use a folder on this PC')
    folder = out.absolute().parent
    if not folder.is_dir():
        raise Refused(f'the output folder does not exist: {folder}')
    # The parents of the real folder: a junction may lead into a protected one.
    folder = folder.resolve()
    if is_network(folder):
        raise Refused('the output path is on the network; use a folder on this PC')
    for d in (data, *real_dirs(env)):
        if inside(folder, d):
            raise Refused('the output path is inside the data folder')
    if inside(folder, REPO) or any((p / '.git').exists() for p in (folder, *folder.parents)):
        raise Refused('the output path is inside a Git repository')
    if any(env.get(v) and inside(folder, Path(env[v])) for v in ONEDRIVE_VARIABLES):
        raise Refused('the output path is inside OneDrive, which would upload the file')
    target = folder / out.name
    partial = partial_of(target)
    if os.path.lexists(target):
        raise Refused(f'the file exists already: {target}')
    if os.path.lexists(partial):
        raise Refused(f'an unfinished file of an earlier run exists; it may hold text, so check and delete it: {partial}')
    return target


def partial_of(target: Path) -> Path:
    return target.with_name(target.name + '.partial')


def day_start(d: date) -> int:
    """The start of a local day in epoch milliseconds."""
    return int(datetime.combine(d, time.min).timestamp() * 1000)


def iso(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000).astimezone().isoformat(timespec='seconds')


def read_rows(data: Path) -> tuple[list[sqlite3.Row], list[sqlite3.Row], dict[int, dict]]:
    """All rows of both tables from one short read-only transaction. The database is closed on
    return: an open transaction would keep text on the disk while the user clears the cache."""
    file = data / 'core.sqlite'
    if not file.is_file():
        raise Refused(f'no database: {file}')
    # as_uri escapes characters such as '#', which would cut off the read-only mode.
    db = sqlite3.connect(file.resolve().as_uri() + '?mode=ro', uri=True, timeout=10, isolation_level=None)
    try:
        db.row_factory = sqlite3.Row
        db.execute('BEGIN')
        columns = {r['name'] for r in db.execute('PRAGMA table_info(translation)')}
        missing = {'src', 'meta'} - columns
        if missing:
            raise Refused(f'the database is from a core older than 0.16.0 (missing: {", ".join(sorted(missing))}); start the new core once')
        pairs = db.execute('SELECT rowid AS id, created, used, hits, soft, meta, src, out FROM translation ORDER BY created, rowid').fetchall()
        # The parallel test of a second model (core 0.17.0); older databases have no such table.
        shadow = {}
        if db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'shadow'").fetchone():
            rows = db.execute('SELECT t.rowid AS id, s.out, s.hard, s.soft, s.ms FROM shadow s JOIN translation t ON t.key = s.key WHERE s.done IS NOT NULL')
            shadow = {r['id']: {'out': r['out'], 'hard': json.loads(r['hard']), 'soft': json.loads(r['soft']), 'ms': r['ms']} for r in rows}
        failures = db.execute('SELECT at, reasons, src, out FROM failure ORDER BY at, rowid').fetchall()
        return pairs, failures, shadow
    finally:
        db.close()


def build(pairs, failures, shadow: dict[int, dict], start: int | None, end: int | None, limit: int | None) -> tuple[list[dict], list[dict], int, int]:
    """The records, and the numbers of pairs without English text: all, and those used in the period."""
    def in_period(ms: int) -> bool:
        return (start is None or ms >= start) and (end is None or ms < end)

    # (time that counts for the period, row, meta)
    chosen = []
    empty = empty_used = 0
    for r in pairs:
        if r['src'] is None:
            empty += 1
            empty_used += in_period(r['used'])
            continue
        meta = json.loads(r['meta']) if r['meta'] else None
        # Made by an older core: such a row is old, but the user saw it at its last use.
        at = r['created'] if meta and 'core' in meta else r['used']
        if in_period(at):
            chosen.append((at, r, meta))
    if limit is not None:
        chosen = sorted(chosen, key=lambda c: (c[0], c[1]['id']), reverse=True)[:limit]
        chosen.sort(key=lambda c: (c[1]['created'], c[1]['id']))
    out_pairs = [
        {'type': 'pair', 'n': n, 'created': iso(r['created']), 'used': iso(r['used']), 'hits': r['hits'], 'soft': json.loads(r['soft']), 'meta': meta, 'src': r['src'], 'out': r['out'],
         **({'shadow': shadow[r['id']]} if r['id'] in shadow else {})}
        for n, (_, r, meta) in enumerate(chosen, 1)
    ]
    out_failures = [
        {'type': 'failure', 'n': n, 'at': iso(r['at']), 'reasons': json.loads(r['reasons']), 'src': r['src'], 'out': r['out']}
        for n, r in enumerate((f for f in failures if in_period(f['at'])), 1)
    ]
    return out_pairs, out_failures, empty, empty_used


def publish(partial: Path, target: Path) -> None:
    """Gives the finished file its name and never overwrites a file that appeared meanwhile."""
    if os.name == 'nt':
        os.rename(partial, target)  # refuses an existing target
        return
    # On other systems rename overwrites; a new link refuses an existing name.
    try:
        os.link(partial, target)
    except FileExistsError:
        raise
    except OSError:
        # A file system without links (for example exFAT): a new file takes the name first.
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            # Also an error while the last part is written (at the end of `with`) removes the file.
            with os.fdopen(fd, 'wb') as out, open(partial, 'rb') as done:
                shutil.copyfileobj(done, out)
        except BaseException:
            os.unlink(target)
            raise
    os.unlink(partial)


def write(target: Path, records: list[dict]) -> None:
    partial = partial_of(target)
    created = False
    try:
        with open(partial, 'x', encoding='utf-8', newline='\n') as f:
            created = True
            for r in records:
                f.write(json.dumps(r, ensure_ascii=False) + '\n')
        publish(partial, target)
        created = False
    except FileExistsError:
        raise Refused(f'the file appeared during the export, nothing was overwritten: {target}') from None
    finally:
        if created:
            partial.unlink(missing_ok=True)


def parse_args(argv):
    p = argparse.ArgumentParser(description='Exports the stored translation pairs to one JSON Lines file.')
    p.add_argument('--out', required=True, type=Path, help='the file to write (a new file in an existing folder)')
    p.add_argument('--since', type=date.fromisoformat, metavar='YYYY-MM-DD', help='first day, local time')
    p.add_argument('--until', type=date.fromisoformat, metavar='YYYY-MM-DD', help='last day, local time, the whole day included')
    p.add_argument('--limit', type=int, help='at most this number of pairs, the newest first')
    p.add_argument('--data', type=Path, help='another data folder, for tests')
    a = p.parse_args(argv)
    if a.limit is not None and a.limit < 1:
        p.error('--limit must be 1 or more')
    if a.since and a.until and a.since > a.until:
        p.error('--since is after --until')
    return a


def run(argv, env=os.environ, stdin=None, stdout=None) -> int:
    stdin, stdout = stdin or sys.stdin, stdout or sys.stdout
    a = parse_args(argv)

    def say(text: str) -> None:
        print(text, file=stdout, flush=True)

    try:
        data = a.data or Path(env.get('SOLOMONS_RING_DATA') or standard_dir(env))
        # Anything below or above a real folder counts as real too.
        real = a.data is None or any(inside(data.absolute(), d) or inside(d.absolute(), data) for d in real_dirs(env))
        if real:
            # Before anything is read.
            if any(env.get(v) for v in AGENT_VARIABLES):
                raise Refused('this is the session of an agent; the owner of the data runs this script in a normal terminal')
            if not (stdin.isatty() and stdout.isatty()):
                raise Refused('the export of real data needs an interactive terminal')
        target = check_output(a.out, data, env)
        start = day_start(a.since) if a.since else None
        end = day_start(a.until + timedelta(days=1)) if a.until else None
        pairs, failures, empty, empty_used = build(*read_rows(data), start, end, a.limit)

        say(f'Period:   {a.since or "the beginning"} to {a.until or "now"}')
        say(f'Pairs:    {len(pairs)}')
        say(f'Failures: {len(failures)} (translations that the checks rejected)')
        second = sum('shadow' in p for p in pairs)
        if second:
            say(f'Second:   {second} pairs also have the translation of the second model')
        say(f'Left out: {empty} pairs without English text, {empty_used} of them used in the period')
        say(f'File:     {target}')
        if not pairs and not failures:
            say('Nothing to export.')
            return 0
        if real:
            say('The file will hold text of your chats and documents. Type "export" to write it:')
            if stdin.readline().strip().lower() != 'export':
                say('Nothing was written.')
                return 1
        write(target, pairs + failures)
        say('Written. Check the file before you give it to anyone, and delete it after use.')
        return 0
    except Refused as e:
        say(f'Refused: {e}')
        return 2
    except (sqlite3.Error, OSError) as e:
        say(f'Failed: {e}')
        return 3
    except KeyboardInterrupt:
        say('Stopped. Nothing was written.')
        return 130


if __name__ == '__main__':
    sys.exit(run(sys.argv[1:]))
