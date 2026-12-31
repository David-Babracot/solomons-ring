"""Tests of tools/export_pairs.py with artificial databases only. Usage: python tools/test_export_pairs.py"""
import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import export_pairs as ep  # noqa: E402

TABLES = """
CREATE TABLE translation (key TEXT PRIMARY KEY, out TEXT NOT NULL, soft TEXT NOT NULL,
  created INTEGER NOT NULL, used INTEGER NOT NULL, hits INTEGER NOT NULL DEFAULT 0, src TEXT, meta TEXT);
CREATE TABLE failure (at INTEGER NOT NULL, src TEXT, out TEXT, reasons TEXT);
"""
DAY = date(2026, 3, 10)
META = json.dumps({'form': 'plain', 'kind': 'chat', 'entries': [{'en': 'One day', 'target': '1日'}], 'core': '0.16.0'})
OLD_META = json.dumps({'form': 'plain', 'kind': 'chat', 'entries': []})


def ms(d: date, hour: int = 12, minute: int = 0) -> int:
    return int(datetime(d.year, d.month, d.day, hour, minute).timestamp() * 1000)


class Tty(io.StringIO):
    def isatty(self):
        return True


class Export(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        # '#' in the name: a database address made by hand would lose its read-only mode.
        self.data = self.root / 'data #1'
        self.out = self.root / 'out'
        self.data.mkdir()
        self.out.mkdir()
        self.env = {'LOCALAPPDATA': str(self.root / 'local')}
        self.target = self.out / 'pairs.jsonl'

    def db(self, folder=None) -> sqlite3.Connection:
        c = sqlite3.connect((folder or self.data) / 'core.sqlite', isolation_level=None)
        self.addCleanup(c.close)
        return c

    def fill(self, folder=None) -> sqlite3.Connection:
        c = self.db(folder)
        c.execute('PRAGMA journal_mode = WAL')
        c.executescript(TABLES)
        later = DAY + timedelta(days=5)
        rows = [
            ('b', '二番目', '["bold marks differ"]', ms(DAY, 23, 59), ms(later), 3, 'Second', META),
            ('a', '「引用」\n次の行 "x"', '[]', ms(DAY, 0, 0), ms(DAY), 0, 'First\n"quoted"', META),
            ('c', '三番目', '[]', ms(DAY + timedelta(days=1), 0, 0), ms(later), 0, 'Third', META),
            # An older core made it, and the user saw it again later.
            ('old', '古い', '[]', ms(DAY - timedelta(days=90)), ms(DAY), 1, 'Old', OLD_META),
            ('none1', '原文なし', '[]', 1, ms(DAY), 9, None, None),
            ('none2', '原文なし', '[]', 1, 2, 9, None, None),
        ]
        c.executemany('INSERT INTO translation (key, out, soft, created, used, hits, src, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', rows)
        c.execute('INSERT INTO failure VALUES (?, ?, ?, ?)', (ms(DAY), 'Costs $5', '5円', '["currency changed: $5"]'))
        return c

    def run_it(self, *args, data=True, env=None, stdin=None, stdout=None):
        argv = ['--out', str(self.target), *args]
        if data:
            argv += ['--data', str(self.data)]
        stdout = stdout or io.StringIO()
        code = ep.run(argv, env=self.env if env is None else env, stdin=stdin or io.StringIO(), stdout=stdout)
        return code, stdout.getvalue()

    def records(self, kind='pair'):
        lines = self.target.read_text(encoding='utf-8').split('\n')
        self.assertEqual(lines.pop(), '')
        return [r for r in map(json.loads, lines) if r['type'] == kind]

    def test_everything_in_order(self):
        c = self.fill()
        before = list(c.iterdump())
        code, text = self.run_it()
        self.assertEqual(code, 0, text)
        pairs = self.records()
        self.assertEqual([p['src'] for p in pairs], ['Old', 'First\n"quoted"', 'Second', 'Third'])
        self.assertEqual([p['n'] for p in pairs], [1, 2, 3, 4])
        self.assertEqual(pairs[1]['out'], '「引用」\n次の行 "x"')
        self.assertEqual(pairs[1]['meta'], json.loads(META))
        self.assertEqual(pairs[2]['soft'], ['bold marks differ'])
        self.assertTrue(pairs[1]['created'].startswith('2026-03-10T00:00:00'))
        failure = self.records('failure')[0]
        self.assertEqual((failure['src'], failure['reasons']), ('Costs $5', ['currency changed: $5']))
        self.assertIn('2 pairs without English text, 2 of them', text)
        for secret in ('First', 'Second', '二番目', 'Costs', '原文'):
            self.assertNotIn(secret, text)
        self.assertEqual(list(c.iterdump()), before)
        self.assertEqual([p.name for p in self.out.iterdir()], ['pairs.jsonl'])

    def test_the_second_model(self):
        c = self.fill()
        c.execute('CREATE TABLE shadow (key TEXT PRIMARY KEY, at INTEGER NOT NULL, context TEXT, done INTEGER, out TEXT, hard TEXT, soft TEXT, ms INTEGER)')
        c.execute("INSERT INTO shadow VALUES ('a', 1, NULL, 2, '別の訳', '[]', '[\"number: 1\"]', 4200)")
        c.execute("INSERT INTO shadow VALUES ('b', 1, 'waits', NULL, NULL, NULL, NULL, NULL)")
        code, text = self.run_it()
        self.assertEqual(code, 0, text)
        self.assertIn('Second:   1 pairs', text)
        self.assertNotIn('別の訳', text)
        found = {p['src']: p.get('shadow') for p in self.records()}
        self.assertEqual(found['First\n"quoted"'], {'out': '別の訳', 'hard': [], 'soft': ['number: 1'], 'ms': 4200})
        self.assertIsNone(found['Second'])

    def test_period_is_whole_local_days(self):
        self.fill()
        code, text = self.run_it('--since', '2026-03-10', '--until', '2026-03-10')
        self.assertEqual(code, 0, text)
        # The old row counts by its last use.
        self.assertEqual([p['src'] for p in self.records()], ['Old', 'First\n"quoted"', 'Second'])
        self.assertIn('2 pairs without English text, 1 of them', text)

    def test_limit_takes_the_newest(self):
        self.fill()
        self.run_it('--limit', '2')
        self.assertEqual([p['src'] for p in self.records()], ['Second', 'Third'])

    def test_nothing_in_the_period(self):
        self.fill()
        code, text = self.run_it('--since', '2027-01-01')
        self.assertEqual(code, 0)
        self.assertIn('Nothing to export', text)
        self.assertFalse(self.target.exists())

    def test_database_of_an_older_core(self):
        self.db().executescript(TABLES.replace(', src TEXT, meta TEXT', ''))
        code, text = self.run_it()
        self.assertEqual(code, 2)
        self.assertIn('older than 0.16.0', text)

    def test_no_database(self):
        code, text = self.run_it()
        self.assertEqual(code, 2)
        self.assertFalse((self.data / 'core.sqlite').exists())

    def test_a_core_that_writes(self):
        c = self.fill()
        c.execute('BEGIN IMMEDIATE')
        c.execute("INSERT INTO translation VALUES ('x', 'x', '[]', 1, 1, 0, 'Not yet', NULL)")
        self.assertEqual(self.run_it()[0], 0)
        c.execute('COMMIT')
        self.assertNotIn('Not yet', [p['src'] for p in self.records()])

    def test_a_core_that_crashed(self):
        # A process that ends without closing leaves the write-ahead log.
        code = (
            'import os, sqlite3, sys; c = sqlite3.connect(sys.argv[1], isolation_level=None); c.execute("PRAGMA journal_mode = WAL"); '
            'c.executescript(sys.argv[2]); c.execute("INSERT INTO translation VALUES (\'k\', \'訳\', \'[]\', 1773100000000, 1773100000000, 0, \'In the log\', NULL)"); os._exit(0)'
        )
        subprocess.run([sys.executable, '-X', 'utf8', '-c', code, str(self.data / 'core.sqlite'), TABLES], check=True)
        self.assertTrue((self.data / 'core.sqlite-wal').exists())
        code, text = self.run_it()
        self.assertEqual(code, 0, text)
        self.assertEqual([p['src'] for p in self.records()], ['In the log'])

    def real(self) -> dict:
        folder = self.root / 'local' / 'solomons-ring'
        folder.mkdir(parents=True)
        self.fill(folder)
        self.data = folder
        return self.env

    def test_real_data_needs_a_terminal_and_no_agent(self):
        self.real()
        for data in (False, True):
            code, text = self.run_it(data=data)
            self.assertEqual(code, 2)
            self.assertIn('interactive terminal', text)
            code, text = self.run_it(data=data, env={**self.env, 'CLAUDECODE': '1'}, stdin=Tty('export\n'), stdout=Tty())
            self.assertEqual(code, 2)
            self.assertIn('agent', text)
        # The folder of the environment is real too.
        code, text = self.run_it(env={'LOCALAPPDATA': str(self.out), 'SOLOMONS_RING_DATA': str(self.data)})
        self.assertIn('interactive terminal', text)
        self.assertFalse(self.target.exists())

    def test_real_data_asks_first(self):
        self.real()
        code, text = self.run_it(data=False, stdin=Tty('y\n'), stdout=Tty())
        self.assertEqual(code, 1)
        self.assertEqual(list(self.out.iterdir()), [])

        # While the script waits, no transaction is open: the write-ahead log can be emptied.
        other = self.db(self.data)
        results = []

        class Answer(Tty):
            def readline(self, *a):
                other.execute("UPDATE translation SET hits = 100 WHERE key = 'a'")
                results.append(other.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone())
                return 'export\n'

        code, text = self.run_it(data=False, stdin=Answer(), stdout=Tty())
        self.assertEqual(code, 0, text)
        self.assertEqual(results[0][0], 0)
        self.assertEqual(len(self.records()), 4)

    def refused(self, target: Path, reason: str, env=None):
        self.target = target
        code, text = self.run_it(env=env)
        self.assertEqual(code, 2, f'{target}: {text}')
        self.assertIn(reason, text)

    def test_forbidden_output(self):
        self.fill()
        self.refused(self.data / 'p.jsonl', 'data folder')
        (self.data / 'deep').mkdir()
        self.refused(self.data / 'deep' / 'p.jsonl', 'data folder')
        self.refused(ep.REPO / 'p.jsonl', 'Git repository')
        git = self.root / 'project'
        (git / '.git').mkdir(parents=True)
        (git / 'sub').mkdir()
        self.refused(git / 'sub' / 'p.jsonl', 'Git repository')
        self.refused(self.out / 'p.jsonl', 'OneDrive', {**self.env, 'OneDrive': str(self.out)})
        self.refused(self.root / 'missing' / 'p.jsonl', 'does not exist')
        (self.out / 'there.jsonl').write_text('keep', encoding='utf-8')
        self.refused(self.out / 'there.jsonl', 'exists already')
        (self.out / 'p.jsonl.partial').write_text('keep', encoding='utf-8')
        self.refused(self.out / 'p.jsonl', 'unfinished file')
        self.assertEqual({p.name: p.read_text(encoding='utf-8') for p in self.out.iterdir()}, {'there.jsonl': 'keep', 'p.jsonl.partial': 'keep'})

    @unittest.skipUnless(os.name == 'nt', 'Windows paths')
    def test_forbidden_output_in_other_spellings(self):
        self.fill()
        self.refused(Path(str(self.data).upper()) / 'p.jsonl', 'data folder')
        link = self.root / 'link'
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(link), str(self.data)], check=True, capture_output=True)
        self.refused(link / 'p.jsonl', 'data folder')
        repo_link = self.root / 'repo'
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(repo_link), str(ep.REPO / 'tools')], check=True, capture_output=True)
        self.refused(repo_link / 'p.jsonl', 'Git repository')
        self.refused(Path('//localhost/C$/p.jsonl'), 'network')
        self.refused(Path('\\\\?\\' + str(self.data)) / 'p.jsonl', 'network')
        # Links are removed as links, so the clean-up never follows them.
        os.rmdir(link)
        os.rmdir(repo_link)

    def test_an_error_leaves_no_partial_file(self):
        self.fill()
        for error in (OSError('disk full'), KeyboardInterrupt()):
            with mock.patch.object(ep, 'publish', side_effect=error):
                code, _ = self.run_it()
            self.assertNotEqual(code, 0)
            self.assertEqual(list(self.out.iterdir()), [])

    def test_a_file_that_appears_is_not_overwritten(self):
        self.fill()
        # The file appears just before the last step; the system itself must refuse it.
        step = 'rename' if os.name == 'nt' else 'link'
        real = getattr(os, step)

        def late(a, b):
            Path(b).write_text('keep', encoding='utf-8')
            real(a, b)

        with mock.patch.object(ep.os, step, side_effect=late):
            code, text = self.run_it()
        self.assertEqual(code, 2)
        self.assertEqual([(p.name, p.read_text(encoding='utf-8')) for p in self.out.iterdir()], [('pairs.jsonl', 'keep')])

    @unittest.skipIf(os.name == 'nt', 'rename refuses an existing file there')
    def test_a_file_system_without_links(self):
        self.fill()
        with mock.patch.object(ep.os, 'link', side_effect=OSError('not supported')):
            code, _ = self.run_it()
        self.assertEqual((code, [p.name for p in self.out.iterdir()]), (0, ['pairs.jsonl']))
        target = self.out / 'pairs.jsonl'
        lines = target.read_text(encoding='utf-8')
        self.assertTrue(lines)
        target.unlink()

        with mock.patch.object(ep.os, 'link', side_effect=OSError('not supported')), mock.patch.object(ep.shutil, 'copyfileobj', side_effect=OSError('disk full')):
            code, _ = self.run_it()
        self.assertNotEqual(code, 0)
        self.assertEqual(list(self.out.iterdir()), [])

        def late(a, b):
            Path(b).write_text('keep', encoding='utf-8')
            raise OSError('not supported')

        with mock.patch.object(ep.os, 'link', side_effect=late):
            code, _ = self.run_it()
        self.assertEqual((code, [(p.name, p.read_text(encoding='utf-8')) for p in self.out.iterdir()]), (2, [('pairs.jsonl', 'keep')]))


if __name__ == '__main__':
    unittest.main()
