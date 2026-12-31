"""A stand-in for claude in filter mode. For each input line it prints a fixed set of output
lines. When the input ends, it exits with code 7. With the argument --linger it ignores the
end of the input and sleeps, so a test can check that it dies together with the relay.
FAKE_CLAUDE_LINES names a file whose lines replace the fixed set. FAKE_CLAUDE_HELPER_FILE: it
starts a helper that ignores a polite end, as an MCP server may, and writes the helper's process id
into that file."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time

LINES = [
    # Raw text, so that numbers, key order and escapes can be compared byte by byte.
    '{"type":"system","subtype":"init","session_id":"s1","cost":0.10,"big":12345678901234567890}',
    '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}},"parent_tool_use_id":null}',
    '{"type":"assistant","message":{"id":"msg_1","role":"assistant","content":[{"type":"thinking","thinking":"plan","signature":"x"}],"usage":{"input_tokens":3,"cost":1.50}},"parent_tool_use_id":null,"session_id":"s1","uuid":"u1"}',
    '{"type":"assistant","message":{"id":"msg_1","role":"assistant","content":[{"type":"text","text":"Hello \\u2028 \\"world\\" 日本語 ' + "\\n" + 'second line"}],"usage":{"input_tokens":3,"cost":1.50}},"parent_tool_use_id":null,"session_id":"s1","uuid":"u2"}',
    '{"type":"assistant","message":{"id":"msg_2","role":"assistant","content":[{"type":"text","text":"subagent text"}]},"parent_tool_use_id":"toolu_1","session_id":"s1","uuid":"u3"}',
    '{"type":"assistant","message":{"id":"msg_3","role":"assistant","content":[{"type":"tool_use","id":"toolu_2","name":"Bash","input":{"command":"ls"}}]},"parent_tool_use_id":null,"session_id":"s1","uuid":"u4"}',
    '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_2","content":"{\\"type\\":\\"assistant\\"}"}]},"parent_tool_use_id":null}',
    '{"type":"result","subtype":"success","result":"Hello","note":"\\"type\\":\\"assistant\\"","total_cost_usd":0.0012300}',
    'not json at all "type":"assistant"',
]

MAIN_TEXT_INDEX = 3


def main() -> int:
    out = sys.stdout.buffer
    pid_file = os.environ.get("FAKE_CLAUDE_PID_FILE")
    if pid_file:
        with open(pid_file, "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
    helper_file = os.environ.get("FAKE_CLAUDE_HELPER_FILE")
    if helper_file:
        code = "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('ready', flush=True); time.sleep(120)"
        if os.environ.get("FAKE_CLAUDE_HELPER_OUTPUT") == "shared":
            # A helper that got the output of claude and never closes it.
            helper = subprocess.Popen([sys.executable, "-c", code.replace("print('ready', flush=True); ", "")], stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            helper = subprocess.Popen([sys.executable, "-c", code], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            assert helper.stdout
            helper.stdout.readline()
        with open(helper_file, "w", encoding="utf-8") as f:
            f.write(str(helper.pid))
    out.write((json.dumps({"type": "fake", "argv": sys.argv[1:]}) + "\n").encode())
    out.flush()
    lines = LINES
    custom = os.environ.get("FAKE_CLAUDE_LINES")
    if custom:
        with open(custom, encoding="utf-8") as f:
            lines = [l.rstrip("\n") for l in f if l.strip()]
    for raw in sys.stdin.buffer:
        out.write(b'{"type":"echo","line":' + json.dumps(raw.decode("utf-8", "replace")).encode() + b"}\n")
        for line in lines:
            out.write(line.encode("utf-8") + b"\n")
        out.flush()
    if "--linger" in sys.argv:
        time.sleep(600)
    return 7


if __name__ == "__main__":
    sys.exit(main())
