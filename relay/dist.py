"""Put a relay built on this PC where the development plugin uses it:
relay/dist-local/win32-x64/solomons-ring-relay.exe.

Usage: uv run python -X utf8 relay/dist.py

The plugin worker prefers this folder when it exists, and copies the file to
%LOCALAPPDATA%\\solomons-ring\\bin\\ (the path for Orca's Command setting) when it starts, with the
rename-and-clean logic of plugin/relay-setup.ts. While the plugin is a development plugin, writing
this file restarts the worker, which then copies the new relay at once.

`relay/dist-local/` is ignored by Git: a program built on a PC keeps paths of that PC, so it is
never published. The relay that releases carry (`relay/dist/win32-x64/`) is built by GitHub
Actions (`.github/workflows/relay-build.yml`). deploy.py stays for the older setup that names
relay/bin/ in Orca.
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BUILT = HERE / "target" / "release" / "solomons-ring-relay.exe"
DIST = HERE / "dist-local" / "win32-x64"


def main() -> int:
    if not BUILT.exists():
        print("not built: run cargo build --release first")
        return 1
    DIST.mkdir(parents=True, exist_ok=True)
    target = DIST / BUILT.name
    tmp = target.with_suffix(".exe.tmp")
    shutil.copy2(BUILT, tmp)
    tmp.replace(target)
    print(f"{target} ({target.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
