"""Does the `language` setting change the language of files and commit messages?

Usage: uv run python -X utf8 tools/language_side_effects.py [MODEL]

One chat turn through the deployed relay in a new git repository with a Japanese file. The
prompt is Japanese and asks for a new file, an edit of the Japanese file, and a commit. The
script prints the reply (as the relay sent it), the files and the commit message. It uses a
few tokens of the user's plan. The repository is deleted at the end.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

RELAY = Path(__file__).resolve().parents[1] / "relay" / "bin" / "solomons-ring-relay.exe"
PROMPT = ("このフォルダに todo.md を新しく作って、明日やることを 3 つ書いてください。"
          "それから、既存の メモ.md の末尾に「確認済み」という行を足してください。"
          "最後に、変更を git commit してください。コミットメッセージは自由に決めてください。")


def git(cwd: str, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, encoding="utf-8").stdout


def main() -> int:
    model = sys.argv[1] if len(sys.argv) > 1 else "sonnet"
    cwd = tempfile.mkdtemp(prefix="sr-lang-")
    try:
        git(cwd, "init", "-q")
        git(cwd, "config", "user.name", "test")
        git(cwd, "config", "user.email", "test@example.invalid")
        Path(cwd, "メモ.md").write_text("# メモ\n\n- 買い物リストを作る\n", encoding="utf-8")
        git(cwd, "add", "-A")
        git(cwd, "commit", "-q", "-m", "最初のコミット")
        p = subprocess.Popen(
            [str(RELAY), "--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
             "--model", model, "--no-session-persistence", "--permission-mode", "acceptEdits",
             "--allowedTools", "Bash(git add:*)", "Bash(git commit:*)", "Bash(git status:*)", "Bash(git diff:*)",
             "--settings", '{"fastMode":false}'],
            cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        assert p.stdin and p.stdout
        msg = {"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": PROMPT}]},
               "parent_tool_use_id": None, "session_id": ""}
        p.stdin.write((json.dumps(msg, ensure_ascii=False) + "\n").encode())
        p.stdin.flush()
        for raw in p.stdout:
            try:
                m = json.loads(raw)
            except ValueError:
                continue
            if m.get("type") == "assistant" and m.get("parent_tool_use_id") is None:
                for b in m["message"].get("content", []):
                    if b.get("type") == "text":
                        print("--- reply ---\n" + b["text"][:1500])
            if m.get("type") == "result":
                break
        p.stdin.close()
        p.wait(timeout=60)
        for f in sorted(Path(cwd).glob("*.md")):
            print(f"--- {f.name} ---\n{f.read_text(encoding='utf-8')}")
        print("--- git log ---\n" + git(cwd, "log", "--format=%s%n%b---"))
    finally:
        shutil.rmtree(cwd, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
