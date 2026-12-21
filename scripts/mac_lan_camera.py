#!/usr/bin/env python3
"""Capture one live X2D or X1C keyframe over LAN Only Liveview using Studio’s printer CA."""

import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lan_camera import printer_ip, snapshot, write_frame  # noqa: E402

CA = "/Applications/BambuStudio.app/Contents/Resources/cert/printer.cer"


def capture(studio):
    ip = printer_ip(os.environ["BAMBU_CAMERA_HOST"])
    serial = os.environ["BAMBU_CAMERA_EXPECTED_SERIAL"]
    config = json.loads((studio / "BambuStudio.conf").read_text())
    if not serial or config["app"]["user_last_selected_machine"] != serial:
        raise ValueError("Wrong printer")
    code = config["access_code"][serial]
    if not code:
        raise ValueError("Missing access code")
    return snapshot(ip, serial, code, CA)


if __name__ == "__main__":
    try:
        write_frame(sys.argv[1], capture(Path.home() / "Library/Application Support/BambuStudio"))
    except (
        OSError,
        ValueError,
        TypeError,
        LookupError,
        AttributeError,
        subprocess.SubprocessError,
    ):
        sys.exit(
            "No live frame. Check LAN Only Liveview, Studio printer selection, Python 3.10+ and ffmpeg."
        )
