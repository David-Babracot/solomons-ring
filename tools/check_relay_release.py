"""Checks of the relay outside the repository (plugin 0.10.0). Orca's plugin directory refuses
repositories with executable files, so `relay/release.json` names the programs in this repository's
GitHub release `relay-v<version>`.

Usage:
  python tools/check_relay_release.py --tree              every tracked file: what the directory refuses
  python tools/check_relay_release.py --files <folder>    programs before their publication
  python tools/check_relay_release.py --published         downloads them without an account
  add --attest to check GitHub's build certificates too (needs `gh` with a login)

`--published` uses the plugin's own download (`tools/fetch_relays.mjs`, needs Node 24), so it follows
the same rules for addresses. The program of this system must also start and name the version of
`relay/release.json`: the plugin refuses it otherwise.

Each of the last two compares the names, the sizes, the checksums and the kind of program with
`relay/release.json`; `--attest` demands the workflow relay-build of this repository, the commit that
`relay/release.json` names, and a runner of GitHub. Exit code 0: all correct; 1: findings.
"""
from __future__ import annotations

import hashlib
import json
import platform as platform_module
import re
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REPO = "David-Babracot/solomons-ring"
PLATFORMS = ("win32-x64", "darwin-arm64")
# The first bytes of what may be in the repository although it is no text.
IMAGES = (b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff", b"GIF87a", b"GIF89a", b"wOFF", b"wOF2")


def refused(mode: str, data: bytes) -> str | None:
    """Why Orca's directory would refuse a tracked file (orca.dev/plugins/add, read on 2027-01-01)."""
    if mode == "120000":
        return "a symbolic link"
    if mode == "160000":
        return "a submodule"
    if data.startswith(IMAGES) or (data[:4] == b"RIFF" and data[8:12] == b"WEBP"):
        return None
    if program(data) or data[:4] == b"\x7fELF":
        return "an executable file"
    return "a binary file" if b"\0" in data else None


def program(data: bytes) -> str | None:
    """The system that a program is for, from its first bytes."""
    if data[:2] == b"MZ" and len(data) >= 64:
        at = struct.unpack_from("<I", data, 60)[0]
        if data[at : at + 4] == b"PE\0\0":
            return {0x8664: "win32-x64", 0xAA64: "win32-arm64"}.get(struct.unpack_from("<H", data, at + 4)[0], "another Windows")
        return "another Windows"
    if len(data) >= 8 and struct.unpack_from("<I", data)[0] in (0xFEEDFACF, 0xBEBAFECA):
        return {0x0100000C: "darwin-arm64", 0x01000007: "darwin-x64"}.get(struct.unpack_from("<I", data, 4)[0], "another macOS")
    return None


def tree() -> list[str]:
    found = []
    listing = subprocess.run(["git", "ls-files", "-s", "-z"], cwd=ROOT, capture_output=True, check=True).stdout
    for entry in filter(None, listing.split(b"\0")):
        head, name = entry.split(b"\t", 1)
        mode, blob, _ = head.decode().split()
        data = b"" if mode == "160000" else subprocess.run(["git", "cat-file", "blob", blob], cwd=ROOT, capture_output=True, check=True).stdout
        why = refused(mode, data)
        if why:
            found.append(f"{name.decode('utf-8', 'replace')}: {why}")
    return found


def wrong(pin: dict, platform: str, data: bytes) -> list[str]:
    """What does not fit `relay/release.json`."""
    f = pin["files"][platform]
    found = []
    if len(data) != f["size"]:
        found.append(f"{f['name']}: {len(data)} bytes, not {f['size']}")
    digest = hashlib.sha256(data).hexdigest()
    if digest != f["sha256"]:
        found.append(f"{f['name']}: SHA-256 {digest}, not {f['sha256']}")
    if program(data) != platform:
        found.append(f"{f['name']}: a program for {program(data)}, not for {platform}")
    return found


def fetch(folder: Path) -> None:
    """As a user: the plugin's own download, without an account."""
    subprocess.run(["node", "--disable-warning=ExperimentalWarning", str(ROOT / "tools" / "fetch_relays.mjs"), str(folder)])


def here() -> str:
    machine = platform_module.machine().lower()
    return f"{sys.platform}-{ {'amd64': 'x64', 'x86_64': 'x64', 'aarch64': 'arm64'}.get(machine, machine) }"


def names_itself(path: Path) -> str:
    """The version that a program of this system names; it was checked before."""
    path.chmod(0o755)
    try:
        r = subprocess.run([str(path), "--solomons-ring-relay-version"], capture_output=True, text=True, timeout=20)
        # The plugin does not accept a program that ends with an error either.
        return r.stdout.strip() if r.returncode == 0 else f"nothing (exit code {r.returncode})"
    except (OSError, subprocess.TimeoutExpired) as e:
        return f"nothing ({type(e).__name__})"


def attested(pin: dict, path: Path) -> bool:
    command = ["gh", "attestation", "verify", str(path), "--repo", REPO, "--signer-workflow", f"{REPO}/.github/workflows/relay-build.yml", "--source-digest", pin["commit"], "--deny-self-hosted-runners"]
    return subprocess.run(command, stdout=subprocess.DEVNULL).returncode == 0


def check(pin: dict, where, attest: bool, system: str | None = None) -> list[str]:
    found = []
    if not re.fullmatch(r"[0-9a-f]{40}", str(pin.get("commit"))):
        found.append("relay/release.json: commit")
    if sorted(pin["files"]) != sorted(PLATFORMS):
        found.append(f"relay/release.json: {sorted(pin['files'])}, not {sorted(PLATFORMS)}")
        return found
    for platform in PLATFORMS:
        path = where(platform)
        if path is None or not path.is_file():
            found.append(f"{pin['files'][platform]['name']}: not there")
            continue
        errors = wrong(pin, platform, path.read_bytes())
        if not errors and attest and not attested(pin, path):
            errors.append(f"{path.name}: no build certificate of relay-build for commit {pin['commit'][:7]}")
        runs = not errors and platform == system
        if runs and (named := names_itself(path)) != pin["version"]:
            errors.append(f"{path.name}: names itself {named}, not {pin['version']}")
        found += errors
        if not errors:
            print(f"ok   {path.name}{' with its build certificate' if attest else ''}{', starts here' if runs else ''}")
    return found


def main(argv: list[str]) -> int:
    attest = "--attest" in argv
    rest = [a for a in argv if a != "--attest"]
    if rest == ["--tree"]:
        found = tree()
    elif rest[:1] == ["--files"] and len(rest) == 2 or rest == ["--published"]:
        pin = json.loads((ROOT / "relay" / "release.json").read_text(encoding="utf-8"))
        if rest[0] == "--files":
            found = check(pin, lambda p: Path(rest[1]) / pin["files"][p]["name"], attest, here())
        else:
            with tempfile.TemporaryDirectory() as folder:
                fetch(Path(folder))
                found = check(pin, lambda p: Path(folder) / pin["files"][p]["name"], attest, here())
    else:
        print(__doc__)
        return 2
    for f in found:
        print(f"FAIL {f}")
    print("relay check: " + ("ok" if not found else f"{len(found)} findings"))
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
