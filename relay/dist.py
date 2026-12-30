"""Put a relay built on this PC where the development plugin uses it:
relay/dist-local/<platform>-<arch>/ (win32-x64, darwin-arm64, darwin-x64).

Usage: uv run python -X utf8 relay/dist.py

The plugin worker prefers this folder when it exists, and copies the file to the `bin` folder in
the data folder (the path for Orca's Command setting) when it starts, with the rename-and-clean
logic of plugin/relay-setup.ts. While the plugin is a development plugin, writing this file
restarts the worker, which then copies the new relay at once.

`relay/dist-local/` is ignored by Git: a program built on a PC keeps paths of that PC, so it is
never published. The relays that releases carry (`relay/dist/`) are built by GitHub Actions
(`.github/workflows/relay-build.yml`). deploy.py stays for the older setup that names relay/bin/
in Orca (Windows).
"""
from __future__ import annotations

import os
import platform
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
NAME = "solomons-ring-relay" + (".exe" if os.name == "nt" else "")
BUILT = HERE / "target" / "release" / NAME


def node_platform() -> str:
    """The folder name in Node's words: `process.platform`-`process.arch`."""
    machine = platform.machine().lower()
    return f"{sys.platform}-{ {'amd64': 'x64', 'x86_64': 'x64', 'aarch64': 'arm64'}.get(machine, machine) }"


def main() -> int:
    if not BUILT.exists():
        print("not built: run cargo build --release first")
        return 1
    dist = HERE / "dist-local" / node_platform()
    dist.mkdir(parents=True, exist_ok=True)
    target = dist / NAME
    tmp = target.with_name(NAME + ".tmp")
    shutil.copy2(BUILT, tmp)
    tmp.replace(target)
    print(f"{target} ({target.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
