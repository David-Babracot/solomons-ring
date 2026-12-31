"""Send a Markdown file to the running core service and print the result with the timing.

Usage: uv run python -X utf8 tools/try_core.py <file.md> [deadline_ms] [cwd]
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.request
from pathlib import Path


def token() -> str:
    """The token of the running core (`core.token` in its data folder)."""
    local = os.environ.get("LOCALAPPDATA")
    data = os.environ.get("SOLOMONS_RING_DATA") or (Path(local) / "solomons-ring" if local else Path.home() / ".local" / "share" / "solomons-ring")
    return (Path(data) / "core.token").read_text(encoding="utf-8").strip()


def main() -> int:
    text = Path(sys.argv[1]).read_text(encoding="utf-8")
    deadline = int(sys.argv[2]) if len(sys.argv) > 2 else 120000
    cwd = sys.argv[3] if len(sys.argv) > 3 else str(Path.cwd())
    body = json.dumps({"text": text, "session": "try", "cwd": cwd, "deadline_ms": deadline}).encode()
    req = urllib.request.Request("http://127.0.0.1:8790/translate", data=body, headers={"Content-Type": "application/json", "Authorization": f"Bearer {token()}"})
    t0 = time.perf_counter()
    with urllib.request.urlopen(req, timeout=deadline / 1000 + 30) as r:
        d = json.loads(r.read())
    took = time.perf_counter() - t0
    print({k: v for k, v in d.items() if k != "text"}, f"wall={took:.1f}s chars={len(text)}")
    print("=" * 60)
    print(d["text"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
