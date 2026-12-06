"""Copy the built relay to relay/bin/solomons-ring-relay.exe, the path that the Orca setting names.

Usage: uv run python -X utf8 relay/deploy.py

Windows locks the file of a running program against writing, but it allows a rename. So when
chats run through the old relay, the old file is renamed to solomons-ring-relay.<n>.old and the
new file takes its name. Running chats keep the old program; new chats get the new one. Old
files that are no longer locked are deleted. The settings file is copied only when bin/ has none.

The path of bin/solomons-ring-relay.exe must stay valid as long as Orca terminal sessions that
were started through it exist (HANDOVER4.md 4, rule 11).
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BUILT = HERE / "target" / "release" / "solomons-ring-relay.exe"
BIN = HERE / "bin"
TARGET = BIN / "solomons-ring-relay.exe"
CFG = BIN / "solomons-ring-relay.cfg"
EXAMPLE = HERE / "solomons-ring-relay.example.cfg"


def main() -> int:
    if not BUILT.exists():
        print("not built: run cargo build --release first")
        return 1
    BIN.mkdir(exist_ok=True)
    for old in BIN.glob("solomons-ring-relay.*.old"):
        try:
            old.unlink()
            print(f"deleted {old.name}")
        except OSError:
            print(f"still in use: {old.name}")
    if TARGET.exists():
        try:
            TARGET.unlink()
        except OSError:
            n = 1
            while (BIN / f"solomons-ring-relay.{n}.old").exists():
                n += 1
            TARGET.rename(BIN / f"solomons-ring-relay.{n}.old")
            print(f"the old relay is in use: renamed to solomons-ring-relay.{n}.old")
    shutil.copy2(BUILT, TARGET)
    print(f"deployed {TARGET} ({TARGET.stat().st_size} bytes)")
    if not CFG.exists():
        shutil.copy2(EXAMPLE, CFG)
        print(f"settings copied to {CFG}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
