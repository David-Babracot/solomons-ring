"""One short chat turn of the real claude through the deployed relay, shaped like an Orca chat.

Usage: uv run python -X utf8 relay/tests/real_run.py [PROMPT] [MODEL]

It uses a few tokens of the user's plan (default model haiku, one prompt, no session record).
It sends one user message on the input, waits for the `result` line, closes the input, and
prints the final assistant texts as the relay sent them, the timing and the cache figures.
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

RELAY = Path(__file__).resolve().parents[1] / "bin" / "solomons-ring-relay.exe"


def main() -> int:
    prompt = sys.argv[1] if len(sys.argv) > 1 else "月について、短い段落を2つ書いてください。"
    model = sys.argv[2] if len(sys.argv) > 2 else "haiku"
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as cwd:
        t0 = time.perf_counter()
        p = subprocess.Popen(
            [str(RELAY), "--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
             "--include-partial-messages", "--model", model, "--no-session-persistence",
             "--settings", '{"fastMode":false}'],
            cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert p.stdin and p.stdout
        msg = {"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": prompt}]},
               "parent_tool_use_id": None, "session_id": ""}
        p.stdin.write((json.dumps(msg, ensure_ascii=False) + "\n").encode())
        p.stdin.flush()
        t_partial_end = None
        for raw in p.stdout:
            try:
                m = json.loads(raw)
            except ValueError:
                continue
            kind = m.get("type")
            if kind == "stream_event" and m.get("event", {}).get("type") == "content_block_delta":
                t_partial_end = time.perf_counter()
            if kind == "assistant":
                usage = m["message"].get("usage", {})
                for block in m["message"].get("content", []):
                    if block.get("type") == "text":
                        held = time.perf_counter() - (t_partial_end or t0)
                        print(f"--- assistant text (held about {held:.1f}s after the last partial text) ---")
                        print(block["text"])
                print(f"cache_read={usage.get('cache_read_input_tokens')} cache_creation={usage.get('cache_creation_input_tokens')}")
            if kind == "result":
                break
        p.stdin.close()
        code = p.wait(timeout=60)
        print(f"exit code {code}, {time.perf_counter() - t0:.1f}s")
        err = p.stderr.read().decode("utf-8", "replace") if p.stderr else ""
        if err.strip():
            print("stderr:", err[:500])
    return 0


if __name__ == "__main__":
    sys.exit(main())
