import os
import ssl
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import lan_camera as lc

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
ENV = {
    "BAMBU_CAMERA_HOST": "192.168.1.7",
    "BAMBU_CAMERA_EXPECTED_SERIAL": "selected",
    "BAMBU_ACCESS_CODE": "code",
    "BAMBU_PRINTER_CA": "/ca.pem",
}


@patch.object(lc, "snapshot", return_value=b"\xff\xd8frame\xff\xd9")
class LanCamera(unittest.TestCase):
    def main(self, env, out="unused.jpg"):
        with patch.dict(os.environ, env, clear=True), patch.object(sys, "argv", ["lan_camera.py", out]):
            lc.main()

    def test_main_requires_env(self, snap):
        for missing in ("BAMBU_CAMERA_EXPECTED_SERIAL", "BAMBU_ACCESS_CODE", "BAMBU_PRINTER_CA"):
            with self.assertRaises(ValueError):
                self.main({k: v for k, v in ENV.items() if k != missing})
        snap.assert_not_called()
        with tempfile.TemporaryDirectory() as folder:
            out = os.path.join(folder, "frame.jpg")
            self.main(ENV, out)
            snap.assert_called_once_with("192.168.1.7", "selected", "code", "/ca.pem")
            self.assertEqual(Path(out).read_bytes(), snap.return_value)
            with self.assertRaises(FileExistsError):  # never writes through an existing file or link
                self.main(ENV, out)

    def test_public_host_rejected(self, snap):
        for host in ("203.0.113.1", "127.0.0.1", "printer.local", ""):
            with self.assertRaises(ValueError):
                self.main({**ENV, "BAMBU_CAMERA_HOST": host})
        snap.assert_not_called()

    @patch.object(lc.socket, "create_connection")
    @patch.object(ssl.SSLContext, "wrap_socket")
    @patch.object(ssl.SSLContext, "load_verify_locations")
    def test_ca_list_loads_every_file(self, load, wrap, connect, snap):
        tls = wrap.return_value.__enter__.return_value
        tls.getpeercert.side_effect = [{"subject": ((("commonName", "selected"),),)}, b"leaf"]
        lc.camera_context("192.168.1.7", "selected", "/studio.pem" + os.pathsep + "/bundled.pem")
        self.assertEqual(load.call_args_list[:2], [((), {"cafile": "/studio.pem"}), ((), {"cafile": "/bundled.pem"})])

    def test_scripts_run_standalone(self, snap):
        # both entry points import the shared code when run as scripts, and fail without a traceback
        for script in ("lan_camera.py", "mac_lan_camera.py"):
            r = subprocess.run([sys.executable, str(SCRIPTS / script), "unused.jpg"], capture_output=True, text=True, timeout=30,
                               env={k: v for k, v in os.environ.items() if k in ("PATH", "HOME", "SYSTEMROOT", "USERPROFILE")})
            self.assertEqual(r.returncode, 1, r.stderr)
            self.assertIn("No live frame", r.stderr)
            self.assertNotIn("Traceback", r.stderr)


if __name__ == "__main__":
    unittest.main()
