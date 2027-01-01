"""Tests of `check_relay_release.py`: what the directory refuses, and programs that do not fit the pin.

Usage: python -X utf8 tools/test_check_relay_release.py
"""
from __future__ import annotations

import hashlib
import struct
import sys
import tempfile
import unittest
from pathlib import Path

import check_relay_release as c


def exe(machine: int = 0x8664) -> bytes:
    data = bytearray(200)
    data[:2] = b"MZ"
    struct.pack_into("<I", data, 60, 100)
    data[100:104] = b"PE\0\0"
    struct.pack_into("<H", data, 104, machine)
    return bytes(data)


def macho(cpu: int = 0x0100000C) -> bytes:
    return struct.pack("<II", 0xFEEDFACF, cpu) + bytes(100)


class Tests(unittest.TestCase):
    def test_tree(self):
        for mode, data, why in [
            ("100644", exe(), "executable"),  # a Windows program has no mode that tells
            ("100755", macho(), "executable"),
            ("100755", b"\x7fELF" + bytes(60), "executable"),
            ("120000", b"README.md", "link"),
            ("160000", b"", "submodule"),
            ("100644", b"PK\x03\x04\0\0", "binary"),
        ]:
            self.assertIn(why, c.refused(mode, data) or "", (mode, data[:4]))
        for data in [b"text", "日本語".encode(), b"", b"\x89PNG\r\n\x1a\n\0\0", b"RIFF\0\0\0\0WEBP"]:
            self.assertIsNone(c.refused("100644", data))
        self.assertIsNone(c.refused("100755", b"#!/bin/sh\n"))

    def test_programs(self):
        files = {"win32-x64": exe(), "darwin-arm64": macho()}
        pin = {"version": "1.0.0", "commit": "a" * 40, "files": {p: {"name": p, "size": len(d), "sha256": hashlib.sha256(d).hexdigest()} for p, d in files.items()}}
        with tempfile.TemporaryDirectory() as folder:
            at = Path(folder)
            where = lambda p: at / p
            self.assertEqual(len(c.check(pin, where, False)), 2)
            for p, d in files.items():
                (at / p).write_bytes(d)
            self.assertEqual(c.check(pin, where, False), [])
            (at / "win32-x64").write_bytes(exe()[:-1] + b"x")
            self.assertEqual(["SHA-256" in f for f in c.check(pin, where, False)], [True])
            # The right checksum, but the programs are exchanged.
            swapped = {**pin, "files": {"win32-x64": pin["files"]["darwin-arm64"], "darwin-arm64": pin["files"]["win32-x64"]}}
            (at / "win32-x64").write_bytes(exe())
            self.assertEqual([f.split(": ")[1] for f in c.check(swapped, lambda p: at / swapped["files"][p]["name"], False)], ["a program for darwin-arm64, not for win32-x64", "a program for win32-x64, not for darwin-arm64"])
            # Correct bytes, but the program names another version (or does not start at all).
            named = c.names_itself
            try:
                c.names_itself = lambda path: "0.9.0"
                self.assertEqual(c.check(pin, where, False, "win32-x64"), ["win32-x64: names itself 0.9.0, not 1.0.0"])
                c.names_itself = lambda path: "1.0.0"
                self.assertEqual(c.check(pin, where, False, "win32-x64"), [])
            finally:
                c.names_itself = named
            self.assertIn("nothing", c.names_itself(at / "win32-x64"))
            if sys.platform != "win32":
                (at / "fails").write_text("#!/bin/sh\necho 1.0.0\nexit 1\n")
                self.assertEqual(c.names_itself(at / "fails"), "nothing (exit code 1)")
        self.assertTrue(c.check({**pin, "commit": "main"}, lambda p: None, False)[0].endswith("commit"))
        self.assertEqual(len(c.check({**pin, "files": {}}, lambda p: None, False)), 1)
        self.assertEqual([c.program(exe(0xAA64)), c.program(macho(0x01000007)), c.program(b"MZ"), c.program(b"")], ["win32-arm64", "darwin-x64", None, None])


if __name__ == "__main__":
    unittest.main()
