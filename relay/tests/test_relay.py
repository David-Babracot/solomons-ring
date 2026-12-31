"""Tests of the relay (Windows and macOS) against fake_claude.py and a fake core service. No real
claude runs, so no tokens are used.

Usage: uv run python -X utf8 relay/tests/test_relay.py

Each test copies the built relay into a temporary folder with its own settings file.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
WINDOWS = os.name == "nt"
EXE = ".exe" if WINDOWS else ""
RELAY = "solomons-ring-relay" + EXE
CLAUDE = "claude" + EXE
BUILT = HERE.parent / "target" / "release" / RELAY
FAKE = HERE / "fake_claude.py"
CFG = "solomons-ring-relay.cfg"
VERSION_FLAG = "--solomons-ring-relay-version"
RELAY_VERSION = re.search(r'^version = "(.+)"', (HERE.parent / "Cargo.toml").read_text(encoding="utf-8"), re.M).group(1)

sys.path.insert(0, str(HERE))
from fake_claude import LINES, MAIN_TEXT_INDEX  # noqa: E402

FAILS: list[str] = []
ORIGINAL = [l.encode("utf-8") for l in LINES]


def check(name: str, ok: bool, detail: str = "") -> None:
    print(("ok   " if ok else "FAIL ") + name + (f": {detail}" if detail and not ok else ""))
    if not ok:
        FAILS.append(name)


class FakeCore:
    """Answers like the core service. `delay` holds each translation; `status` is returned."""

    def __init__(self, delay: float = 0.0, status: str = "ok") -> None:
        self.delay, self.status = delay, status
        # Like a core with the target language Japanese. None: the field is missing (an old core).
        self.mark: str | None = "〔未訳〕"
        self.fold_label: str | None = "原文 (English)"
        self.language_name = "Japanese"
        # Question strings that stay English: the core puts its mark in front of them.
        self.untranslated: set[str] = set()
        self.requests: list[dict] = []
        # The Authorization header of each POST (step 2: the relay sends the core's token).
        self.auth: list[str | None] = []
        self.prefetches: list[dict] = []
        # POST /relay/report bodies (relay 0.6.0, core 0.11.0).
        self.reports: list[dict] = []
        self.warms = 0
        # POST /documents/expect bodies (relay 0.10.0, core 0.21.0).
        self.documents: list[dict] = []
        # Extra fields of GET /health (core 0.12: translate_ready, not_ready).
        self.health: dict = {}
        core = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a) -> None:  # quiet
                pass

            def reply(self, body: dict) -> None:
                data = json.dumps(body, ensure_ascii=False).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self) -> None:
                self.reply({"ok": True, "name": "solomons-ring-core", "language_name": core.language_name, **core.health})

            def do_POST(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
                core.auth.append(self.headers.get("Authorization"))
                if self.path == "/warm":
                    core.warms += 1
                    return self.reply({"ok": True})
                if self.path == "/prefetch":
                    core.prefetches.append(body)
                    return self.reply({"queued": 1, "known": 0})
                if self.path == "/documents/expect":
                    core.documents.append(body)
                    return self.reply({"ok": True})
                if self.path == "/relay/report":
                    core.reports.append(body)
                    return self.reply({"ok": True})
                core.requests.append(body)
                time.sleep(core.delay)
                if self.path == "/translate/items":
                    # A question card (core 0.10): one answer per string; English ones come back
                    # unchanged with translated: false.
                    items = [{"text": s, "translated": False} if s in core.untranslated else {"text": "訳:" + s, "translated": True} for s in body["items"]]
                    return self.reply({"items": items, "status": core.status})
                text = "訳:" + body["text"]
                reply = {"text": text, "status": core.status}
                if core.mark is not None:
                    reply["mark"] = core.mark
                if core.fold_label is not None:
                    reply["fold_label"] = core.fold_label
                self.reply(reply)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    @property
    def addr(self) -> str:
        return f"127.0.0.1:{self.server.server_address[1]}"

    def close(self) -> None:
        self.server.shutdown()


def setup(tmp: Path, **settings: str) -> Path:
    exe = tmp / RELAY
    shutil.copy2(BUILT, exe)
    # The fake claude lives in a folder whose name starts with "n" after a backslash, as
    # "C:\Program Files\nodejs" does: a path must never be read as an escape.
    nested = tmp / "nfake"
    nested.mkdir(exist_ok=True)
    shutil.copy2(FAKE, nested / FAKE.name)
    lines = [f"claude = {sys.executable}", "claude_arg = -X", "claude_arg = utf8", f"claude_arg = {nested / FAKE.name}"]
    # A token file of the test, never the user's real one.
    (tmp / "core.token").write_text("abc123", encoding="utf-8")
    if "core_token_file" not in settings:
        lines.append(f"core_token_file = {tmp / 'core.token'}")
    lines += [f"{k} = {v}" for k, v in settings.items()]
    (tmp / CFG).write_text("\n".join(lines) + "\n", encoding="utf-8")
    return exe


def run(exe: Path, args: list[str], stdin: bytes) -> tuple[int, list[bytes]]:
    p = subprocess.run([str(exe), *args], input=stdin, capture_output=True, timeout=60)
    return p.returncode, p.stdout.split(b"\n")[:-1]


def alive(pid: int) -> bool:
    if not WINDOWS:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        return True
    # tasklist writes its "no task" message in the console code page, not in UTF-8.
    out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH"], capture_output=True, text=True, errors="replace").stdout
    return str(pid) in out


CHAT = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"]


def test_translate() -> None:
    core = FakeCore()
    with tempfile.TemporaryDirectory() as d:
        exe = setup(Path(d), core=core.addr)
        code, out = run(exe, CHAT, b'{"type":"user"}\n')
        check("translate: exit code of claude is returned", code == 7, str(code))
        body = out[2:]
        changed = [i for i, (a, b) in enumerate(zip(body, ORIGINAL)) if a != b]
        check("translate: only the main text message changed", changed == [MAIN_TEXT_INDEX] and len(body) == len(ORIGINAL), str(changed))
        before, after = json.loads(ORIGINAL[MAIN_TEXT_INDEX]), json.loads(body[MAIN_TEXT_INDEX])
        text = before["message"]["content"][0]["text"]
        want = "訳:" + text + "\n\n<details>\n<summary>原文 (English)</summary>\n\n" + text + "\n\n</details>"
        check("translate: text is translation + folded original", after["message"]["content"][0]["text"] == want, repr(after["message"]["content"][0]["text"][:80]))
        after["message"]["content"][0]["text"] = text
        check("translate: nothing else in the message changed", after == before)
        check("translate: key order is kept", list(after) == list(before) and list(after["message"]) == list(before["message"]))
        check("translate: numbers keep their digits", b'"cost":1.50' in body[MAIN_TEXT_INDEX])
        check("translate: U+2028 stays escaped", " ".encode() not in body[MAIN_TEXT_INDEX] and b"\\u2028" in body[MAIN_TEXT_INDEX])
        check("translate: one request with session and cwd", len(core.requests) == 1 and core.requests[0]["session"] == "s1"
              and core.requests[0]["cwd"] and 29000 <= core.requests[0]["deadline_ms"] <= 30000, str(core.requests))
        check("translate: the user message warms PLaMo", core.warms == 1, str(core.warms))
        check("token: every request carries the core's token", core.auth and all(a == "Bearer abc123" for a in core.auth), str(core.auth))
        (Path(d) / "core.token").write_text("new456", encoding="utf-8")
        core.auth.clear()
        run(exe, CHAT, b'{"type":"user"}\n')
        check("token: a new token is read at the next request", core.auth and all(a == "Bearer new456" for a in core.auth), str(core.auth))
        (Path(d) / "core.token").unlink()
        core.auth.clear()
        run(exe, CHAT, b'{"type":"user"}\n')
        check("token: without a token file, no header", core.auth and all(a is None for a in core.auth), str(core.auth))
        argv = json.loads(out[0])["argv"]
        check("translate: no instruction and no language without settings", argv == CHAT, str(argv))
    core.close()


def test_fold_off_and_status() -> None:
    core = FakeCore(status="skipped")
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        exe = setup(tmp, core=core.addr, fold="off")
        _, out = run(exe, CHAT, b"{}\n")
        check("status skipped: the original passes", out[2:] == ORIGINAL)
        core.status = "partial"
        time.sleep(1.1)
        _, out = run(exe, CHAT, b"{}\n")
        text = json.loads(ORIGINAL[MAIN_TEXT_INDEX])["message"]["content"][0]["text"]
        check("fold off: only the translation", json.loads(out[2 + MAIN_TEXT_INDEX])["message"]["content"][0]["text"] == "訳:" + text)
    core.close()


def test_core_down() -> None:
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        (tmp / "instruction.md").write_text("Write English.\n", encoding="utf-8")
        exe = setup(tmp, core="127.0.0.1:9", instruction_file=str(tmp / "instruction.md"), language="English")
        t0 = time.perf_counter()
        code, out = run(exe, CHAT, b"{}\n")
        took = time.perf_counter() - t0
        check("core down: every line is the original", code == 7 and out[2:] == ORIGINAL, str(code))
        check("core down: no instruction and no language (fail-safe)", json.loads(out[0])["argv"] == CHAT, out[0][:120].decode())
        check("core down: no long wait (core_wait_ms 2.5 s)", took < 6, f"{took:.1f}s")


def test_core_not_ready() -> None:
    """Review after step 4: a core that answers but cannot translate leaves the chat unchanged."""
    core = FakeCore()
    core.health = {"translate_ready": False, "not_ready": "unconfigured"}
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        (tmp / "instruction.md").write_text("Write English.\n", encoding="utf-8")
        exe = setup(tmp, core=core.addr, instruction_file=str(tmp / "instruction.md"), language="English", log="on", log_dir=str(tmp))
        t0 = time.perf_counter()
        code, out = run(exe, CHAT, b"{}\n")
        took = time.perf_counter() - t0
        check("not ready: every line is the original", code == 7 and out[2:] == ORIGINAL, str(code))
        check("not ready: no instruction and no language", json.loads(out[0])["argv"] == CHAT, out[0][:120].decode())
        check("not ready: no translation request and no wait", not core.requests and took < 2.4, f"{len(core.requests)} {took:.1f}s")
        log = (tmp / "relay.log").read_text(encoding="utf-8")
        check("not ready: the log names the reason", "not ready (unconfigured)" in log, log[-300:])
        # Ready again (or an old core without the field): translated as before.
        core.health = {"translate_ready": True}
        _, out = run(exe, CHAT, b"{}\n")
        check("ready: the main text is translated", out[2 + MAIN_TEXT_INDEX] != ORIGINAL[MAIN_TEXT_INDEX] and len(core.requests) == 1)
        # Huge times in the settings: no overflow, the chat still runs (clamped).
        exe = setup(tmp, core=core.addr, deadline_ms="18446744073709551615", core_wait_ms="18446744073709551615", question_deadline_ms="99999999999999")
        code, out = run(exe, CHAT, b"{}\n")
        check("huge times: clamped, the chat runs and translates", code == 7 and len(out) == len(ORIGINAL) + 2 and len(core.requests) == 2, f"{code} {len(out)}")
    core.close()


def windows_shim(tmp: Path, a: Path, b: Path) -> None:
    # D (review after step 4): an npm install has only claude.cmd; the relay runs its target.
    npm = tmp / "npm"
    target_dir = npm / "node_modules" / "@anthropic-ai" / "claude-code" / "bin"
    target_dir.mkdir(parents=True)
    shutil.copy2(b / "claude.exe", target_dir / "claude.exe")
    for name in ("solomons-ring-relay.cfg", "core.token"):
        shutil.copy2(b / name, target_dir / name)
    shutil.copytree(b / "nfake", target_dir / "nfake")
    (npm / "claude.cmd").write_text('@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n', encoding="utf-8")
    env = dict(os.environ, PATH=str(npm), USERPROFILE=str(tmp), HOME=str(tmp))
    p = subprocess.run([str(a / RELAY), "--solomons-ring-find-claude"], capture_output=True, timeout=30, env=env)
    found = json.loads(p.stdout or b"{}")
    check("find flag: the target of claude.cmd", found.get("found") and found.get("kind") == "shim" and found.get("program", "").endswith("bin\\claude.exe"), repr(p.stdout[-300:]))
    p = subprocess.run([str(a / RELAY), *CHAT], input=b'{"type":"user"}\n', capture_output=True, timeout=60, env=env)
    out = p.stdout.split(b"\n")[:-1]
    check("search: an npm claude.cmd is run through its target", p.returncode == 7 and out and json.loads(out[0]).get("type") == "fake", repr(p.stderr[-200:]))


def unix_search(tmp: Path, a: Path, b: Path) -> None:
    """The names on macOS: a link on PATH (npm, the native installer), never a file without the right to run."""
    links = tmp / "links"
    links.mkdir()
    (links / "claude").symlink_to(b / CLAUDE)
    no_run = tmp / "norun"
    no_run.mkdir()
    (no_run / "claude").write_text("text", encoding="utf-8")
    env = dict(os.environ, PATH=f"{no_run}:{links}", HOME=str(tmp))
    p = subprocess.run([str(a / RELAY), "--solomons-ring-find-claude"], capture_output=True, timeout=30, env=env)
    check("find flag: a link on PATH, not a file that cannot run", json.loads(p.stdout or b"{}") == {"found": True, "kind": "exe", "program": str(links / "claude"), "target": None}, repr(p.stdout[-300:]))
    # An app that Finder starts has a short PATH: the native installer's folder is found anyway.
    native = tmp / ".local" / "bin"
    native.mkdir(parents=True)
    (native / "claude").symlink_to(b / CLAUDE)
    p = subprocess.run([str(a / RELAY), "--solomons-ring-find-claude"], capture_output=True, timeout=30, env=dict(env, PATH="/usr/bin:/bin"))
    check("find flag: ~/.local/bin without PATH", json.loads(p.stdout or b"{}").get("program") == str(native / "claude"), repr(p.stdout[-300:]))
    shutil.rmtree(tmp / ".local")


# A Claude Code in a folder that every search reads (macOS): the searches below then find it.
HOME_CLAUDE = not WINDOWS and any(os.access(p, os.X_OK) for p in ("/opt/homebrew/bin/claude", "/usr/local/bin/claude"))


def test_failsafe_and_search() -> None:
    core = FakeCore()
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        shutil.copy2(BUILT, tmp / f"v{EXE}")
        code, out = run(tmp / f"v{EXE}", [VERSION_FLAG], b"")
        check("version flag: the relay answers itself", code == 0 and out == [RELAY_VERSION.encode()], repr(out))

        # B: a relay named claude.exe that runs the fake claude unchanged (plain).
        b = tmp / "b"
        b.mkdir()
        setup(b, core=core.addr, plain="on").rename(b / CLAUDE)
        # A: a relay without a settings file, which must find B on PATH.
        a = tmp / "a"
        a.mkdir()
        shutil.copy2(BUILT, a / RELAY)
        env = dict(os.environ, PATH=str(b), USERPROFILE=str(tmp), HOME=str(tmp))
        p = subprocess.run([str(a / RELAY), *CHAT], input=b'{"type":"user"}\n', capture_output=True, timeout=60, env=env)
        out = p.stdout.split(b"\n")[:-1]
        check("search: claude.exe found on PATH", p.returncode == 7 and out and json.loads(out[0]).get("type") == "fake", repr(p.stderr[-200:]))
        check("no settings file: the chat runs unchanged", out[2:] == ORIGINAL and json.loads(out[0])["argv"] == CHAT and not core.requests and not core.reports)

        # C: a relay named claude.exe alone on PATH must not start itself.
        c = tmp / "c"
        c.mkdir()
        shutil.copy2(BUILT, c / CLAUDE)
        env = dict(os.environ, PATH=str(c), USERPROFILE=str(tmp), HOME=str(tmp))
        p = subprocess.run([str(c / CLAUDE), "--version"], capture_output=True, timeout=30, env=env)
        check("search: never the relay itself", not HOME_CLAUDE and p.returncode == 127 and b"was found on PATH" in p.stderr or HOME_CLAUDE and p.returncode != 127, f"{p.returncode} {p.stderr[-200:]!r}")

        if not WINDOWS:
            unix_search(tmp, a, b)

        if WINDOWS:
            windows_shim(tmp, a, b)

        env = dict(os.environ, PATH=str(c), USERPROFILE=str(tmp), HOME=str(tmp))
        p = subprocess.run([str(c / CLAUDE), "--solomons-ring-find-claude"], capture_output=True, timeout=30, env=env)
        check("find flag: never itself", HOME_CLAUDE or json.loads(p.stdout or b"{}") == {"found": False}, repr(p.stdout))

        # The user's file wins over the plugin's file, and its change is seen while a chat runs.
        exe = setup(tmp, core=core.addr)
        (tmp / "solomons-ring-relay.user.cfg").write_text("fold = off\n", encoding="utf-8")
        _, out = run(exe, CHAT, b"{}\n")
        text = json.loads(ORIGINAL[MAIN_TEXT_INDEX])["message"]["content"][0]["text"]
        check("user settings: fold = off from the user's file", json.loads(out[2 + MAIN_TEXT_INDEX])["message"]["content"][0]["text"] == "訳:" + text)
    core.close()


def test_reports() -> None:
    core = FakeCore()
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        exe = setup(tmp, core=core.addr)
        run(exe, CHAT, b"{}\n")
        check("report: one chat report with the version and the path of claude",
              core.reports == [{"event": "chat", "version": RELAY_VERSION, "claude": sys.executable, "path": str(exe)}], json.dumps(core.reports)[:300])
        check("report: the fixed lines cause no problem report", not any(r["event"] == "problem" for r in core.reports))

        # Claude Code writes JSON with spaces: the byte patterns miss the reply.
        spaced = '{"type": "assistant", "message": {"content": [{"type": "text", "text": "Hi"}]}, "parent_tool_use_id": null}'
        path = tmp / "spaced.jsonl"
        path.write_text(spaced + "\n" + spaced + "\n", encoding="utf-8")
        core.reports.clear()
        p = subprocess.run([str(exe), *CHAT], input=b'{"type":"user"}\n', capture_output=True, timeout=60, env=dict(os.environ, FAKE_CLAUDE_LINES=str(path)))
        out = p.stdout.split(b"\n")[:-1]
        problems = [r for r in core.reports if r["event"] == "problem"]
        check("report: a missed message type is reported once, without text",
              problems == [{"event": "problem", "version": RELAY_VERSION, "kind": "an assistant message was not recognised by its bytes"}], json.dumps(core.reports)[:300])
        check("report: the missed lines still pass unchanged", out[2:] == [spaced.encode()] * 2)

        core.reports.clear()
        env = custom_lines(tmp, [{"type": "assistant", "message": {"content": "Hi"}, "parent_tool_use_id": None}])
        subprocess.run([str(exe), *CHAT], input=b'{"type":"user"}\n', capture_output=True, timeout=60, env=env)
        kinds = [r.get("kind") for r in core.reports if r["event"] == "problem"]
        check("report: an assistant message without a content list", kinds == ["an assistant message without a content list"], str(kinds))

        # Review after step 4: a "type" inside a nested object does not decide the line's type.
        core.reports.clear()
        core.requests.clear()
        nested = {"type": "assistant", "message": {"content": [
            {"type": "tool_use", "id": "t1", "name": "Write", "input": {"note": {"type": "stream_event"}}},
            {"type": "text", "text": "Done."}]}, "parent_tool_use_id": None}
        env = custom_lines(tmp, [nested])
        p = subprocess.run([str(exe), *CHAT], input=b'{"type":"user"}\n', capture_output=True, timeout=60, env=env)
        out = p.stdout.split(b"\n")[:-1]
        check("top-level type: a nested stream_event does not hide the assistant message",
              len(core.requests) == 1 and core.requests[0]["text"] == "Done." and b"\\u8a33" not in out[-1] and "訳:Done.".encode() in out[-1], repr(out[-1][:200]))
    core.close()


def test_settings_in_args() -> None:
    core = FakeCore()
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        (tmp / "instruction.md").write_text("# Reply language\nWrite English.\n", encoding="utf-8")
        exe = setup(tmp, core=core.addr, instruction_file=str(tmp / "instruction.md"), language="English")
        _, out = run(exe, CHAT + ["--settings", '{"fastMode":false}'], b"{}\n")
        argv = json.loads(out[0])["argv"]
        check("chat: instruction added", argv[:2] == ["--append-system-prompt", "# Reply language\nWrite English."], str(argv))
        check("chat: language merged into --settings", argv[-2:] == ["--settings", '{"fastMode":false,"language":"English"}'], str(argv))
        _, out = run(exe, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--settings", '{"disableAllHooks":true}'], b"{}\n")
        argv = json.loads(out[0])["argv"]
        check("discovery run with -p: arguments and lines unchanged",
              argv == ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--settings", '{"disableAllHooks":true}']
              and out[2:] == ORIGINAL, str(argv))
        cfg = tmp / CFG
        cfg.write_text(cfg.read_text(encoding="utf-8") + "plain = on\n", encoding="utf-8")
        n = len(core.requests)
        _, out = run(exe, CHAT, b"{}\n")
        check("plain: nothing changes", out[2:] == ORIGINAL and json.loads(out[0])["argv"] == CHAT and len(core.requests) == n)
    core.close()


def test_direct() -> None:
    core = FakeCore()
    with tempfile.TemporaryDirectory() as d:
        exe = setup(Path(d), core=core.addr, language="English")
        code, out = run(exe, ["--version"], b'{"type":"user"}\n')
        check("direct mode: lines and arguments unchanged, exit code returned",
              code == 7 and out[2:] == ORIGINAL and json.loads(out[0])["argv"] == ["--version"] and not core.requests, str(code))
    core.close()


def test_interrupt_releases() -> None:
    core = FakeCore(delay=8)
    with tempfile.TemporaryDirectory() as d:
        exe = setup(Path(d), core=core.addr)
        p = subprocess.Popen([str(exe), *CHAT], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        assert p.stdin and p.stdout
        n = len(LINES) + 1
        p.stdout.readline()
        p.stdin.write(b'{"type":"user","message":{}}\n')
        p.stdin.flush()
        head = [p.stdout.readline() for _ in range(1 + MAIN_TEXT_INDEX)]  # echo and the lines before the held one
        time.sleep(0.5)
        t0 = time.perf_counter()
        p.stdin.write(b'{"request_id":"r1","type":"control_request","request":{"subtype":"interrupt","cancel_queued":true}}\n')
        p.stdin.flush()
        rest = [p.stdout.readline() for _ in range(n - 1 - MAIN_TEXT_INDEX)]
        took = time.perf_counter() - t0
        check("interrupt: the held message is released at once, unchanged",
              took < 5.0 and rest[0].rstrip(b"\r\n") == ORIGINAL[MAIN_TEXT_INDEX] and len(head) == 1 + MAIN_TEXT_INDEX, f"{took:.2f}s {rest[0][:60]!r}")
        p.stdin.close()
        p.wait(timeout=30)
    core.close()


def test_deadline() -> None:
    core = FakeCore(delay=10)
    with tempfile.TemporaryDirectory() as d:
        exe = setup(Path(d), core=core.addr, deadline_ms="300")
        t0 = time.perf_counter()
        code, out = run(exe, CHAT, b"{}\n")
        took = time.perf_counter() - t0
        check("deadline: the original passes after the deadline and the margin", out[2:] == ORIGINAL and 3.0 < took < 9.0, f"{took:.1f}s")
    core.close()


def unix_kill(tmp: Path, exe: Path, env: dict, pid_file: Path) -> None:
    """A polite end of the relay, and of its whole process group, ends claude too; no watcher stays."""
    for name, end in (("SIGTERM", lambda p: p.terminate()), ("SIGTERM to the group", lambda p: os.killpg(p.pid, signal.SIGTERM))):
        pid_file.unlink()
        p = subprocess.Popen([str(exe), *CHAT, "--linger"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, start_new_session=True)
        assert p.stdout
        p.stdout.readline()
        fake_pid = int(pid_file.read_text())
        time.sleep(0.2)
        end(p)
        p.wait(timeout=10)
        check(f"kill: claude dies with the relay ({name})", gone(fake_pid, 15))
    until = time.time() + 15
    while (left := subprocess.run(["pgrep", "-f", f"{exe} --solomons-ring-watch"], capture_output=True, text=True).stdout) and time.time() < until:
        time.sleep(0.1)
    check("kill: no watcher stays", left == "", left)


def test_kill_and_end() -> None:
    core = FakeCore()
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as d:
        tmp = Path(d)
        exe = setup(tmp, core=core.addr)
        pid_file = tmp / "fake.pid"
        env = dict(os.environ, FAKE_CLAUDE_PID_FILE=str(pid_file))
        p = subprocess.Popen([str(exe), *CHAT, "--linger"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        assert p.stdout
        p.stdout.readline()
        fake_pid = int(pid_file.read_text())
        check("kill: fake claude runs", alive(fake_pid))
        p.kill()  # the relay only, not the tree (TerminateProcess, SIGKILL)
        p.wait(timeout=10)
        check("kill: claude dies with the relay", gone(fake_pid, 15))
        if not WINDOWS:
            unix_kill(tmp, exe, env, pid_file)

        p = subprocess.Popen([str(exe), *CHAT], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        assert p.stdin and p.stdout
        p.stdout.readline()
        t0 = time.perf_counter()
        p.stdin.close()
        code = p.wait(timeout=10)
        took = time.perf_counter() - t0
        check("end: the relay ends after the input ends, at once", code == 7 and took < 5, f"code {code}, {took:.2f}s")
    core.close()


def compact(value: dict) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def custom_lines(tmp: Path, lines: list[dict]) -> dict:
    path = tmp / "lines.jsonl"
    path.write_text("\n".join(compact(l) for l in lines) + "\n", encoding="utf-8")
    return dict(os.environ, FAKE_CLAUDE_LINES=str(path))


def test_prefetch() -> None:
    core = FakeCore()
    def ev(event: dict) -> dict:
        return {"type": "stream_event", "event": event, "session_id": "s1", "parent_tool_use_id": None}
    def delta(text: str) -> dict:
        return ev({"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": text}})
    lines = [
        ev({"type": "message_start", "message": {}}),
        ev({"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": ""}}),
        delta("Para one.\n"), delta("\nPara two"), delta(" more.\n\nTail"),
        {"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Sub one.\n\n"}},
         "session_id": "s1", "parent_tool_use_id": "toolu_9"},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "Para one.\n\nPara two more.\n\nTail"}]}, "parent_tool_use_id": None, "session_id": "s1"},
    ]
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        exe = setup(tmp, core=core.addr)
        env = custom_lines(tmp, lines)
        p = subprocess.run([str(exe), *CHAT], input=b'{"type":"user"}\n', capture_output=True, timeout=60, env=env)
        out = p.stdout.split(b"\n")[:-1]
        texts = [r["text"] for r in core.prefetches]
        check("prefetch: the finished parts go to the core", "Para one.\n\nPara two more.\n\n" in texts and all(t.endswith("\n\n") for t in texts), repr(texts))
        check("prefetch: no part of a subagent, no unfinished tail", not any("Sub one" in t or "Tail" in t for t in texts), repr(texts))
        check("prefetch: stream lines pass unchanged", out[2:7] == [compact(l).encode() for l in lines[:5]])
        check("prefetch: the final message is still translated", len(core.requests) == 1)
        cfg = tmp / CFG
        cfg.write_text(cfg.read_text(encoding="utf-8") + "prefetch = off\n", encoding="utf-8")
        core.prefetches.clear()
        subprocess.run([str(exe), *CHAT], input=b'{"type":"user"}\n', capture_output=True, timeout=60, env=env)
        check("prefetch off: nothing sent", core.prefetches == [], repr(core.prefetches))
    core.close()


def test_reload() -> None:
    """Changed settings count from the first stream event of a reply and from a question card on,
    and a changed token file is used (before 0.8.1 only an `assistant` line reloaded them)."""
    core = FakeCore()
    def ev(event: dict) -> dict:
        return {"type": "stream_event", "event": event, "session_id": "s1", "parent_tool_use_id": None}
    stream = [
        ev({"type": "message_start", "message": {}}),
        ev({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
        ev({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Para one.\n\nTail"}}),
    ]
    questions = [{"question": "Which fruit?", "header": "Fruit", "multiSelect": False, "options": [{"label": "Apple"}, {"label": "Pear"}]}]
    card = [{"type": "control_request", "request_id": "req_1", "request": {"subtype": "can_use_tool", "tool_name": "AskUserQuestion",
             "input": {"questions": questions}, "tool_use_id": "toolu_q", "requires_user_interaction": True}}]
    for name, lines in (("stream", stream), ("card", card)):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            exe = setup(tmp, core=core.addr, prefetch="off", questions="off")
            p = subprocess.Popen([str(exe), *CHAT], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=custom_lines(tmp, lines))
            assert p.stdin and p.stdout
            p.stdout.readline()
            # The report of the chat start comes from a thread, with the old token: wait for it.
            until = time.time() + 10
            while not core.reports and time.time() < until:
                time.sleep(0.02)
            core.reports.clear()
            # The chat runs; now the user's file changes the settings.
            (tmp / "other.token").write_text("other789", encoding="utf-8")
            (tmp / "solomons-ring-relay.user.cfg").write_text(f"prefetch = on\nquestions = on\ncore_token_file = {tmp / 'other.token'}\n", encoding="utf-8")
            core.prefetches.clear()
            core.requests.clear()
            core.auth.clear()
            p.stdin.write(b'{"type":"system"}\n')
            p.stdin.flush()
            out = [p.stdout.readline() for _ in range(1 + len(lines))]
            until = time.time() + 5
            while name == "stream" and not core.prefetches and time.time() < until:
                time.sleep(0.05)
            p.stdin.close()
            p.wait(timeout=30)
            if name == "stream":
                check("reload: the first stream event reloads the settings", [r["text"] for r in core.prefetches] == ["Para one.\n\n"], repr(core.prefetches))
            else:
                check("reload: a question card reloads the settings", len(core.requests) == 1 and "訳:Which fruit?".encode() in out[-1], repr(out[-1][:200]))
            check(f"reload: the token file of the new settings is used ({name})", bool(core.auth) and set(core.auth) == {"Bearer other789"}, str(core.auth))
    core.close()


def test_chain() -> None:
    """Copies of the relay that name each other as claude stop instead of starting without end."""
    core = FakeCore()
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as d:
        tmp = Path(d)
        exes = []
        for name in ("a", "b"):
            (tmp / name).mkdir()
            exes.append(setup(tmp / name, core=core.addr))
        a, b = exes
        user = "solomons-ring-relay.user.cfg"
        (a.parent / user).write_text(f"claude = {b}\n", encoding="utf-8")

        # One copy in between: the chat runs, and only the first relay translates.
        code, out = run(a, CHAT, b'{"type":"user"}\n')
        text = json.loads(out[2 + MAIN_TEXT_INDEX])["message"]["content"][0]["text"] if len(out) > 2 + MAIN_TEXT_INDEX else ""
        check("chain: a relay behind a relay changes nothing, the chat is translated once",
              code == 7 and len(core.requests) == 1 and text.count("<details>") == 1, f"{code} {len(core.requests)} {text[:80]!r}")

        # A relay that a tool inside a chat starts: the variable is inherited, its process is not the parent.
        core.requests.clear()
        env = dict(os.environ, SOLOMONS_RING_RELAY_CHAIN=f"{os.getpid() + 1}:9")
        p = subprocess.run([str(b), *CHAT], input=b'{"type":"user"}\n', capture_output=True, timeout=60, env=env)
        check("chain: a relay started by a tool of a chat works as usual", p.returncode == 7 and len(core.requests) == 1, f"{p.returncode} {p.stderr[-200:]!r}")
        for bad in ("", "x", "1:", "99999999999:1"):
            p = subprocess.run([str(b), "--version"], input=b"", capture_output=True, timeout=60, env=dict(os.environ, SOLOMONS_RING_RELAY_CHAIN=bad))
            check(f"chain: a broken value is ignored ({bad!r})", p.returncode == 7, f"{p.returncode} {p.stderr[-200:]!r}")

        # The loop: a starts b, b starts a.
        (b.parent / user).write_text(f"claude = {a}\n", encoding="utf-8")
        for name, args in (("terminal", ["--version"]), ("chat", CHAT)):
            t0 = time.perf_counter()
            p = subprocess.run([str(a), *args], input=b"", capture_output=True, timeout=60)
            took = time.perf_counter() - t0
            check(f"chain: a loop stops with a clear message ({name})",
                  p.returncode == 127 and p.stderr.count(b"copies of the relay start each other") == 1 and took < 10, f"{p.returncode} {took:.1f}s {p.stderr[-300:]!r}")
    core.close()


def test_log_rotation() -> None:
    core = FakeCore()
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        exe = setup(tmp, core=core.addr, log="on", log_dir=str(tmp))
        log, old = tmp / "relay.log", tmp / "relay.log.1"
        log.write_bytes(b"small\n")
        run(exe, CHAT, b"{}\n")
        check("log: a small log goes on", log.read_bytes().startswith(b"small\n") and not old.exists())
        old.write_bytes(b"older\n")
        big = b"x" * (5 * 1024 * 1024) + b"\n"
        log.write_bytes(big)
        # Another relay still has the log open, as chats do.
        p = subprocess.Popen([str(exe), *CHAT], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        assert p.stdin and p.stdout
        p.stdout.readline()
        check("log: a large log is put aside, one old part is kept", old.read_bytes().startswith(big) and 0 < log.stat().st_size < 10_000)
        log.write_bytes(big)
        code, _ = run(exe, CHAT, b"{}\n")
        check("log: rotation works while another relay has the log open", code == 7 and log.stat().st_size < 10_000, str(log.stat().st_size))
        p.stdin.close()
        p.wait(timeout=30)
    core.close()


def test_question() -> None:
    core = FakeCore()
    questions = [
        {"question": "Which fruit?", "header": "Fruit", "multiSelect": False,
         "options": [{"label": "Apple", "description": "Crisp."}, {"label": "Banana (Recommended)", "description": "Sweet."}]},
        {"question": "Which colors?", "header": "Colors", "multiSelect": True,
         "options": [{"label": "Red"}, {"label": "Blue"}]},
    ]
    lines = [
        {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "toolu_q", "name": "AskUserQuestion", "input": {"questions": questions}}]},
         "parent_tool_use_id": None, "session_id": "s1"},
        {"type": "control_request", "request_id": "req_1", "request": {"subtype": "can_use_tool", "tool_name": "AskUserQuestion",
         "input": {"questions": questions}, "tool_use_id": "toolu_q", "requires_user_interaction": True}},
    ]
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        exe = setup(tmp, core=core.addr)
        env = custom_lines(tmp, lines)
        p = subprocess.Popen([str(exe), *CHAT], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        assert p.stdin and p.stdout
        p.stdout.readline()
        p.stdin.write(b'{"type":"user"}\n')
        p.stdin.flush()
        p.stdout.readline()  # echo
        tool_line = json.loads(p.stdout.readline())
        req_line = json.loads(p.stdout.readline())
        shown = req_line["request"]["input"]["questions"]
        want = [
            {"question": "訳:Which fruit?", "header": "訳:Fruit", "multiSelect": False,
             "options": [{"label": "訳:Apple", "description": "訳:Crisp."}, {"label": "訳:Banana (Recommended)", "description": "訳:Sweet."}]},
            {"question": "訳:Which colors?", "header": "訳:Colors", "multiSelect": True,
             "options": [{"label": "訳:Red"}, {"label": "訳:Blue"}]},
        ]
        check("question: the request shows the translated card", shown == want, json.dumps(shown, ensure_ascii=False)[:200])
        check("question: the tool call shows the same card", tool_line["message"]["content"][0]["input"]["questions"] == want)
        check("question: one translation for the tool call and the request", len(core.requests) == 1, str(len(core.requests)))
        check("question: the strings go as items, without (Recommended)",
              core.requests[0].get("items") == ["Which fruit?", "Fruit", "Apple", "Crisp.", "Banana", "Sweet.", "Which colors?", "Colors", "Red", "Blue"],
              json.dumps(core.requests[0], ensure_ascii=False)[:200])
        check("question: other fields unchanged", req_line["request"]["tool_use_id"] == "toolu_q" and req_line["request_id"] == "req_1")
        answer = {"type": "control_response", "response": {"subtype": "success", "request_id": "req_1", "response": {
            "behavior": "allow", "toolUseID": "toolu_q",
            "updatedInput": {"questions": want, "answers": {"訳:Which fruit?": "訳:Banana (Recommended)", "訳:Which colors?": ["訳:Red", "赤と青の間"]},
                             "annotations": {"訳:Which fruit?": {"notes": "メモ"}}}}}}
        p.stdin.write((json.dumps(answer, ensure_ascii=False) + "\n").encode())
        p.stdin.flush()
        echo = json.loads(p.stdout.readline())
        got = json.loads(echo["line"])["response"]["response"]["updatedInput"]
        check("answer: claude reads its own English card", got["questions"] == questions, json.dumps(got, ensure_ascii=False)[:200])
        check("answer: keys and labels back in English, free text kept",
              got["answers"] == {"Which fruit?": "Banana (Recommended)", "Which colors?": ["Red", "赤と青の間"]}, json.dumps(got["answers"], ensure_ascii=False))
        check("answer: annotation keys back in English", got.get("annotations") == {"Which fruit?": {"notes": "メモ"}})
        # A response to a request that the relay did not translate passes unchanged.
        other = b'{"type":"control_response","response":{"subtype":"success","request_id":"req_9","response":{"behavior":"allow","updatedInput":{"a":1}}}}\n'
        for _ in range(len(lines)):
            p.stdout.readline()
        p.stdin.write(other)
        p.stdin.flush()
        echo = json.loads(p.stdout.readline())
        check("answer: other responses pass unchanged", echo["line"].encode() == other, echo["line"][:80])
        p.stdin.close()
        p.wait(timeout=30)
        cfg = tmp / CFG
        cfg.write_text(cfg.read_text(encoding="utf-8") + "questions = off\n", encoding="utf-8")
        n = len(core.requests)
        out = subprocess.run([str(exe), *CHAT], input=b'{"type":"user"}\n', capture_output=True, timeout=60, env=env).stdout.split(b"\n")[:-1]
        check("questions off: the card passes unchanged", out[2:] == [compact(l).encode() for l in lines] and len(core.requests) == n)
    core.close()


def option_answer(label: str, description: str | None) -> str:
    """Orca's `optionAnswerWithDescription` (1.4.307): `label — description`, at most 1 KiB."""
    detail = (description or "").strip()
    if not detail:
        return label
    prefix = f"{label} — "
    full = prefix + detail
    if len(full.encode()) <= 1024:
        return full
    room = 1024 - len(f"{prefix}…".encode())
    return f"{prefix}{detail.encode()[:room].decode(errors='ignore')}…" if room > 0 else label


def test_question_descriptions() -> None:
    """Orca 1.4.307 and later send a picked option as `label — description` (Orca PR #63674)."""
    core = FakeCore()
    long_text = "Long words here. " * 80  # over 1 KiB: Orca cuts it and ends it with "…"
    questions = [
        {"question": "Which fruit?", "header": "Fruit", "multiSelect": False,
         "options": [{"label": "Apple", "description": "Crisp."}, {"label": "Banana (Recommended)", "description": "Sweet."}]},
        {"question": "Which colors?", "header": "Colors", "multiSelect": True,
         "options": [{"label": "Red", "description": "Like fire."}, {"label": "Blue"}, {"label": "Long", "description": long_text}]},
    ]
    lines = [
        {"type": "control_request", "request_id": "req_d", "request": {"subtype": "can_use_tool", "tool_name": "AskUserQuestion",
         "input": {"questions": questions}, "tool_use_id": "toolu_d", "requires_user_interaction": True}},
    ]
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        exe = setup(tmp, core=core.addr)
        env = custom_lines(tmp, lines)
        p = subprocess.Popen([str(exe), *CHAT], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        assert p.stdin and p.stdout
        p.stdout.readline()
        p.stdin.write(b'{"type":"user"}\n')
        p.stdin.flush()
        p.stdout.readline()  # echo
        shown = json.loads(p.stdout.readline())["request"]["input"]["questions"]
        long_ja = shown[1]["options"][2]["description"]
        check("descriptions: the card is translated", shown[0]["options"][1] == {"label": "訳:Banana (Recommended)", "description": "訳:Sweet."},
              json.dumps(shown[0], ensure_ascii=False)[:200])
        # Typed texts that start like an option (relay 0.9.1): the relay must not put the option there.
        typed = ["訳:Red — 自分で書いた答え", "訳:Red — 訳:Like fire. でも暗い赤", "訳:Blue — 薄い青", "訳:Long — …", "訳:Red — 訳:Like…", "訳:Long — 訳:Long words…"]
        # What Orca sends for the translated card: built with Orca's own rule.
        answers = {
            "訳:Which fruit?": option_answer("訳:Banana (Recommended)", "訳:Sweet."),
            "訳:Which colors?": [option_answer("訳:Red", "訳:Like fire."), "訳:Blue", option_answer("訳:Long", long_ja), "赤 — 自分で書いた答え", *typed],
        }
        answer = {"type": "control_response", "response": {"subtype": "success", "request_id": "req_d", "response": {
            "behavior": "allow", "toolUseID": "toolu_d", "updatedInput": {"questions": shown, "answers": answers}}}}
        p.stdin.write((json.dumps(answer, ensure_ascii=False) + "\n").encode())
        p.stdin.flush()
        got = json.loads(json.loads(p.stdout.readline())["line"])["response"]["response"]["updatedInput"]
        want = {
            "Which fruit?": "Banana (Recommended) — Sweet.",
            "Which colors?": ["Red — Like fire.", "Blue", option_answer("Long", long_text), "赤 — 自分で書いた答え", *typed],
        }
        check("descriptions: `label — description` goes back in English, a label without a description alone, typed text kept",
              got["answers"] == want, json.dumps(got["answers"], ensure_ascii=False)[:300])
        check("descriptions: the English long description is cut at 1 KiB like Orca does",
              len(got["answers"]["Which colors?"][2].encode()) <= 1024 and got["answers"]["Which colors?"][2].endswith("…"))
        check("descriptions: claude reads its own English card", got["questions"] == questions)
        p.stdin.close()
        p.wait(timeout=30)
    core.close()


def test_question_first() -> None:
    """The request of a card can come before its tool call and names no session: the relay sends the
    session of the chat, so the core counts the card as a question (relay 0.9.1)."""
    core = FakeCore()
    questions = [{"question": "Which fruit?", "header": "Fruit", "multiSelect": False, "options": [{"label": "Apple"}, {"label": "Pear"}]}]
    start = {"type": "system", "subtype": "init", "session_id": "s7"}
    call = {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "toolu_q", "name": "AskUserQuestion", "input": {"questions": questions}}]},
            "parent_tool_use_id": None, "session_id": "s7"}
    request = {"type": "control_request", "request_id": "req_1", "request": {"subtype": "can_use_tool", "tool_name": "AskUserQuestion",
               "input": {"questions": questions}, "tool_use_id": "toolu_q", "requires_user_interaction": True}}
    for name, lines in (("request first", [start, request, call]), ("tool call first", [start, call, request])):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            exe = setup(tmp, core=core.addr)
            core.requests.clear()
            p = subprocess.run([str(exe), *CHAT], input=b'{"type":"user"}\n', capture_output=True, timeout=60, env=custom_lines(tmp, lines))
            out = p.stdout.split(b"\n")[:-1]
            check(f"question: one translation with the session of the chat ({name})", [r.get("session") for r in core.requests] == ["s7"], str(core.requests)[:200])
            check(f"question: both lines show the translated card ({name})", all("訳:Which fruit?".encode() in line for line in out[3:5]), repr(out[3:5])[:200])
    core.close()


def test_input_words() -> None:
    """Words of an interrupt inside another message are not an interrupt (relay 0.9.1)."""
    core = FakeCore()
    inside = {"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": '"type":"control_request","request":{"subtype":"interrupt"}'}]},
              "note": {"type": "control_request", "subtype": "interrupt", "request": {"subtype": "interrupt"}}}
    answer = {"type": "control_response", "response": {"subtype": "success", "request_id": "r", "response": {"behavior": "allow", "updatedInput": {"subtype": "interrupt"}}}}
    for name, line in (("user message", inside), ("control response", answer)):
        with tempfile.TemporaryDirectory() as d:
            exe = setup(Path(d), core=core.addr)
            core.requests.clear()
            # The first line ends its turn; the reply to the second one must be translated too.
            _, out = run(exe, CHAT, b'{"type":"user"}\n' + compact(line).encode() + b"\n")
            check(f"input: the words of an interrupt inside a {name} stop no translation", len(core.requests) == 2 and "訳:".encode() in out[-1 - len(LINES) + 1 + MAIN_TEXT_INDEX],
                  str(len(core.requests)))
    core.close()


def test_documents() -> None:
    """The relay tells the core, with the token, which documents Claude asks to translate."""
    core = FakeCore()
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        exe = setup(tmp, core=core.addr)
        a, b = str(tmp / "a.md"), str(tmp / "sub" / "b.md")

        def message(blocks: list[dict], parent: str | None = None) -> dict:
            return {"type": "assistant", "message": {"content": blocks}, "parent_tool_use_id": parent, "session_id": "s1"}

        def use(name: str, given: dict) -> dict:
            return {"type": "tool_use", "id": "t", "name": name, "input": given}

        tool = "mcp__solomons-ring__translate_document"
        lines = [
            message([use(tool, {"path": a})]),
            message([use(tool, {"path": "b.md", "cwd": str(tmp / "sub")})], "toolu_sub"),
            message([use(tool, {"path": "relative.md"}), use("Write", {"path": str(tmp / "c.md"), "note": tool})]),
            message([{"type": "text", "text": f"I call {tool}."}, use("mcp__other__translate_document", {"path": str(tmp / "d.md")})]),
        ]
        # A paused chat that started before the core got another port follows it.
        exe = setup(tmp, core="127.0.0.1:9", plain="on")
        (tmp / "one.jsonl").write_text(compact(lines[0]) + "\n", encoding="utf-8")
        p = subprocess.Popen([str(exe), *CHAT], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=dict(os.environ, FAKE_CLAUDE_LINES=str(tmp / "one.jsonl")))
        assert p.stdin and p.stdout
        p.stdout.readline()
        (tmp / "solomons-ring-relay.user.cfg").write_text(f"core = {core.addr}\n", encoding="utf-8")
        p.stdin.write(b'{"type":"user"}\n')
        p.stdin.close()
        p.stdout.read()
        p.wait(timeout=30)
        check("documents: a paused chat uses the address of the core now", [r["path"] for r in core.documents] == [a], json.dumps(core.documents))
        (tmp / "solomons-ring-relay.user.cfg").unlink()
        for name, plain in (("translated", "off"), ("paused", "on")):
            core.documents.clear()
            core.auth.clear()
            exe = setup(tmp, core=core.addr, plain=plain)
            p = subprocess.run([str(exe), *CHAT], input=b'{"type":"user"}\n', capture_output=True, timeout=60, env=custom_lines(tmp, lines))
            check(f"documents: the called documents are announced, also of a subagent ({name} chat)",
                  sorted(r["path"] for r in core.documents) == sorted([a, b]), json.dumps(core.documents))
            check(f"documents: announced with the token ({name} chat)", core.auth and set(core.auth) == {"Bearer abc123"}, str(core.auth))
            check(f"documents: the lines pass unchanged ({name} chat)", p.stdout.split(b"\n")[2:5] == [compact(l).encode() for l in lines[:3]])
    core.close()


def gone(pid: int, seconds: float) -> bool:
    until = time.time() + seconds
    while alive(pid) and time.time() < until:
        time.sleep(0.1)
    return not alive(pid)


def test_helpers() -> None:
    """What claude started (for example MCP servers) ends with the relay (macOS: relay 0.9.1)."""
    core = FakeCore()
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as d:
        tmp = Path(d)
        exe = setup(tmp, core=core.addr)
        pid_file, helper_file = tmp / "fake.pid", tmp / "helper.pid"
        env = dict(os.environ, FAKE_CLAUDE_PID_FILE=str(pid_file), FAKE_CLAUDE_HELPER_FILE=str(helper_file))

        def start(**options) -> tuple[subprocess.Popen, int, int]:
            p = subprocess.Popen([str(exe), *CHAT, "--linger"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, **options)
            assert p.stdout
            p.stdout.readline()
            return p, int(pid_file.read_text()), int(helper_file.read_text())

        # Orca starts the relay without a terminal, in its own session.
        alone = {} if WINDOWS else {"start_new_session": True}
        p, claude, helper = start(**alone)
        check("helpers: claude and its helper run", alive(claude) and alive(helper))
        p.kill()
        p.wait(timeout=10)
        # The helper ignores the polite end: the watcher ends it after 5 s. A busy computer may need longer.
        check("helpers: both end with a killed relay", gone(claude, 10) and gone(helper, 20), f"claude {alive(claude)} helper {alive(helper)}")

        p, claude, helper = start(**alone)
        assert p.stdin and p.stdout
        p.stdout.close()  # Orca reads no more
        p.stdin.write(b'{"type":"user"}\n')
        p.stdin.flush()
        p.wait(timeout=10)
        check("helpers: both end when nobody reads the output", gone(claude, 10) and gone(helper, 10), f"claude {alive(claude)} helper {alive(helper)}")

        # claude ends by itself and leaves its helper: it ends too, and the relay does not wait for it.
        p = subprocess.Popen([str(exe), *CHAT], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, **alone)
        assert p.stdin and p.stdout
        p.stdout.readline()
        helper = int(helper_file.read_text())
        t0 = time.perf_counter()
        p.stdin.close()
        code = p.wait(timeout=30)
        took = time.perf_counter() - t0
        check("helpers: a helper that claude leaves behind ends after a normal end", code == 7 and gone(helper, 20), f"{code} {alive(helper)}")
        check("helpers: the relay does not wait for it", took < 4, f"{took:.1f}s")

        # The same with a helper that holds the output of claude: every line still arrives, translated.
        p = subprocess.Popen([str(exe), *CHAT], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=dict(env, FAKE_CLAUDE_HELPER_OUTPUT="shared"), **alone)
        assert p.stdin and p.stdout
        core.delay = 5
        p.stdin.write(b'{"type":"user"}\n')
        p.stdin.close()
        out = p.stdout.read().split(b"\n")[:-1]
        code = p.wait(timeout=30)
        core.delay = 0
        helper = int(helper_file.read_text())
        check("helpers: a helper that holds the output does not hold the relay", code == 7 and gone(helper, 20), f"{code} {alive(helper)}")
        check("helpers: and no late translation is cut", len(out) == len(LINES) + 2 and "訳:".encode() in out[2 + MAIN_TEXT_INDEX], str(len(out)))

        if not WINDOWS:
            import fcntl
            import pty
            import termios
            master, slave = pty.openpty()
            p, claude, helper = start(start_new_session=True, preexec_fn=lambda: fcntl.ioctl(slave, termios.TIOCSCTTY, 0))
            check("helpers: in a terminal claude stays in the group of the relay", os.getpgid(claude) == os.getpgid(p.pid) == p.pid)
            p.kill()
            p.wait(timeout=10)
            check("helpers: in a terminal claude ends with a killed relay", gone(claude, 10))
            if alive(helper):
                os.kill(helper, signal.SIGKILL)
            os.close(slave)
            os.close(master)
    core.close()


CORE_START = """
import subprocess, sys
# Like a program that passes on every handle that it may pass on.
flags = {"creationflags": 0x00000008 | 0x00000200} if sys.platform == "win32" else {"start_new_session": True}
subprocess.Popen([sys.executable, sys.argv[1], sys.argv[2]], close_fds=False, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **flags)
"""
CORE = """
import http.server, os, socketserver, sys, threading
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        data = b'{"ok":true,"name":"solomons-ring-core"}'
        self.send_response(200); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
        if self.path == "/quit": threading.Timer(0.1, lambda: os._exit(0)).start()
    def do_POST(self): self.send_error(404)
# Not HTTPServer: it looks up the name of the computer between bind and listen, which takes many
# seconds on some Macs (GitHub's); the relay gives up before that.
class S(socketserver.ThreadingTCPServer):
    allow_reuse_address = os.name != "nt"
threading.Timer(120, lambda: os._exit(0)).start()
S(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
"""


def test_core_start() -> None:
    """A core that the relay starts outlives the chat and must not hold the chat's pipes (relay
    0.9.1: on Windows the pipes are made private before the core starts, not after)."""
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]

    def core_answers(path: str = "/health") -> bool:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=10) as r:
                return r.status == 200
        except OSError:
            return False

    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as d:
        tmp = Path(d)
        exe = setup(tmp, core=f"127.0.0.1:{port}")
        (tmp / "start.py").write_text(CORE_START, encoding="utf-8")
        (tmp / "core.py").write_text(CORE, encoding="utf-8")
        with (tmp / CFG).open("a", encoding="utf-8") as f:
            f.writelines(f"core_start = {a}\n" for a in (sys.executable, tmp / "start.py", tmp / "core.py", port))
        p = subprocess.Popen([str(exe), *CHAT], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        assert p.stdin and p.stdout
        p.stdin.write(b"{}\n")
        p.stdin.close()
        # The output ends when the relay has ended and nobody else holds it.
        ended = threading.Event()
        reader = threading.Thread(target=lambda: (p.stdout.read(), ended.set()), daemon=True)
        reader.start()
        code = p.wait(timeout=60)
        released = ended.wait(10)
        check("core start: the core runs after the chat", code == 7 and core_answers(), str(code))
        check("core start: the core does not hold the pipes of the chat", released)
        core_answers("/quit")
        reader.join(10)


def summary_of(out: list[bytes]) -> str:
    text = json.loads(out[2 + MAIN_TEXT_INDEX])["message"]["content"][0]["text"]
    m = re.search(r"<summary>(.*?)</summary>", text)
    return m.group(1) if m else ""


def test_language() -> None:
    core = FakeCore()
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        core.fold_label = "Original (Englisch)"
        exe = setup(tmp, core=core.addr)
        _, out = run(exe, CHAT, b"{}\n")
        check("language: the fold label comes from the core", summary_of(out) == "Original (Englisch)", summary_of(out))
        core.fold_label = None
        _, out = run(exe, CHAT, b"{}\n")
        check("language: without a label from the core, an English label", summary_of(out) == "Original (English)", summary_of(out))
        time.sleep(1.1)
        exe = setup(tmp, core=core.addr, fold_label="Mine")
        _, out = run(exe, CHAT, b"{}\n")
        check("language: the label of the settings wins", summary_of(out) == "Mine", summary_of(out))

        (tmp / "instruction.md").write_bytes(b"Reply in English.\r\nThe user reads {user_language}.\r\n")
        time.sleep(1.1)
        exe = setup(tmp, core=core.addr, instruction_file=str(tmp / "instruction.md"), user_language="German")
        _, out = run(exe, CHAT, b"{}\n")
        argv = json.loads(out[0])["argv"]
        check("instruction: user_language fills the template", argv[:2] == ["--append-system-prompt", "Reply in English.\nThe user reads German."], str(argv[:2]))
        time.sleep(1.1)
        exe = setup(tmp, core=core.addr, instruction_file=str(tmp / "instruction.md"))
        _, out = run(exe, CHAT, b"{}\n")
        argv = json.loads(out[0])["argv"]
        check("instruction: without user_language, the core names the language", argv[1] == "Reply in English.\nThe user reads Japanese.", argv[1])
        core.language_name = ""
        _, out = run(exe, CHAT, b"{}\n")
        argv = json.loads(out[0])["argv"]
        check("instruction: a core without a language name, a neutral phrase", argv[1] == "Reply in English.\nThe user reads the user's language.", argv[1])
        core.language_name = "Japanese"

    # A question string that stays English keeps its original text.
    core.untranslated = {"Fruit"}
    questions = [{"question": "Which fruit?", "header": "Fruit", "multiSelect": False, "options": [{"label": "Apple"}, {"label": "Pear"}]}]
    lines = [{"type": "control_request", "request_id": "req_1", "request": {"subtype": "can_use_tool", "tool_name": "AskUserQuestion",
              "input": {"questions": questions}, "tool_use_id": "toolu_q", "requires_user_interaction": True}}]
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        exe = setup(tmp, core=core.addr)
        env = custom_lines(tmp, lines)
        out = subprocess.run([str(exe), *CHAT], input=b'{"type":"user"}\n', capture_output=True, timeout=60, env=env).stdout.split(b"\n")[:-1]
        shown = json.loads(out[2])["request"]["input"]["questions"][0]
        check("question: a string that the core did not translate keeps the original",
              shown["header"] == "Fruit" and shown["question"] == "訳:Which fruit?" and shown["options"][0]["label"] == "訳:Apple", json.dumps(shown, ensure_ascii=False))
    core.close()


if __name__ == "__main__":
    if not BUILT.exists():
        sys.exit("not built: run cargo build --release first")
    TESTS = (test_translate, test_fold_off_and_status, test_core_down, test_core_not_ready, test_failsafe_and_search, test_reports, test_settings_in_args,
                 test_direct, test_interrupt_releases, test_deadline, test_kill_and_end, test_prefetch, test_reload, test_chain, test_log_rotation, test_question, test_question_descriptions, test_language,
                 test_question_first, test_input_words, test_documents, test_helpers, test_core_start)
    # Names (without `test_`) as arguments run only those tests.
    for test in TESTS:
        if len(sys.argv) < 2 or test.__name__.removeprefix("test_") in sys.argv[1:]:
            test()
    print(f"\n{len(FAILS)} failed" if FAILS else "\nall passed")
    sys.exit(1 if FAILS else 0)
