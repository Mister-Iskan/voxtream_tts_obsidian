import faulthandler
import os
import sys

from tts_core import runner


if sys.argv.pop(1) == "isolated":
    commands = os.dup(sys.stdin.fileno())
    os.set_inheritable(commands, False)
    with open(os.devnull, "rb") as empty:
        os.dup2(empty.fileno(), sys.stdin.fileno())
    if sys.platform == "win32":
        import _winapi

        if _winapi.GetFileType(_winapi.GetStdHandle(_winapi.STD_INPUT_HANDLE)) != _winapi.FILE_TYPE_CHAR:
            raise RuntimeError("Standard input is not isolated")
    sys.stdin = os.fdopen(commands, "r", encoding="utf-8")

faulthandler.dump_traceback_later(25, repeat=True)
try:
    raise SystemExit(runner.main())
finally:
    faulthandler.cancel_dump_traceback_later()
