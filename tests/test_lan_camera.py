import io
import os
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import MagicMock, patch

from scripts import lan_camera as lc

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
ENV = {
    "BAMBU_CAMERA_HOST": "192.168.1.7",
    "BAMBU_CAMERA_EXPECTED_SERIAL": "selected",
    "BAMBU_ACCESS_CODE": "code",
    "BAMBU_PRINTER_CA": "/ca.pem",
}


def resolver(*addresses):
    return lambda *_args, **_kw: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (a, 0)) for a in addresses]


@patch.object(lc, "snapshot", return_value=b"\xff\xd8frame\xff\xd9")
class LanCamera(unittest.TestCase):
    def setUp(self):
        # not about the ffmpeg guard: the helper has an ffmpeg, as the server always passes one (also on Windows)
        patcher = patch.object(lc, "ffmpeg_bin", return_value="ffmpeg")
        patcher.start()
        self.addCleanup(patcher.stop)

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
            snap.assert_called_once_with("192.168.1.7", "selected", "code", "/ca.pem", False)
            self.assertEqual(Path(out).read_bytes(), snap.return_value)
            with self.assertRaises(FileExistsError):  # never writes through an existing file or link
                self.main(ENV, out)
            # the opt-out needs no serial or CA, but still the access code
            snap.reset_mock()
            insecure = {"BAMBU_CAMERA_HOST": "192.168.1.7", "BAMBU_TLS_INSECURE": "1"}
            with self.assertRaises(ValueError):
                self.main(insecure, os.path.join(folder, "insecure.jpg"))
            self.main({**insecure, "BAMBU_ACCESS_CODE": "code"}, os.path.join(folder, "insecure.jpg"))
            snap.assert_called_once_with("192.168.1.7", "", "code", "", True)

    def test_public_host_rejected(self, snap):
        for host in ("203.0.113.1", "127.0.0.1", "8.8.8.8", "fe80::1", "[fe80::1]", ""):
            with self.assertRaises(ValueError):
                self.main({**ENV, "BAMBU_CAMERA_HOST": host})
        snap.assert_not_called()
        with self.assertRaisesRegex(ValueError, "IPv6"):
            lc.printer_ip("fe80::1")
        # private, CGNAT (Tailscale) and link-local IPv4 are all local
        for host in ("10.1.2.3", "172.31.0.1", "192.168.1.7", "100.64.0.5", "169.254.1.2"):
            self.assertEqual(lc.printer_ip(host), host)

    def test_hostname_must_resolve_to_local_addresses(self, snap):
        self.assertEqual(lc.printer_ip("printer.local", resolver("192.168.1.7")), "192.168.1.7")
        for answer in (resolver("203.0.113.1"), resolver("192.168.1.7", "203.0.113.1")):
            with self.assertRaisesRegex(ValueError, "203.0.113.1"):
                lc.printer_ip("printer.example", answer)
        with patch.object(lc.socket, "getaddrinfo", side_effect=socket.gaierror("no such host")):
            with self.assertRaisesRegex(ValueError, "printer.invalid"):
                lc.printer_ip("printer.invalid")
        # the address that was checked is the one the camera connects to
        with patch.object(lc.socket, "getaddrinfo", resolver("10.0.0.9")):
            with tempfile.TemporaryDirectory() as folder:
                self.main({**ENV, "BAMBU_CAMERA_HOST": "printer.local"}, os.path.join(folder, "frame.jpg"))
        snap.assert_called_once_with("10.0.0.9", "selected", "code", "/ca.pem", False)

    @patch.object(lc.socket, "create_connection")
    @patch.object(ssl.SSLContext, "wrap_socket")
    @patch.object(ssl.SSLContext, "load_verify_locations")
    def test_ca_list_loads_every_file(self, load, wrap, connect, snap):
        tls = wrap.return_value.__enter__.return_value
        tls.getpeercert.side_effect = [{"subject": ((("commonName", "selected"),),)}, b"leaf"]
        lc.camera_context("192.168.1.7", "selected", "/studio.pem" + os.pathsep + "/bundled.pem")
        self.assertEqual(load.call_args_list[:2], [((), {"cafile": "/studio.pem"}), ((), {"cafile": "/bundled.pem"})])

    def test_certificate_failure_is_reported(self, snap):
        refused = (ssl.SSLCertVerificationError(1, "certificate verify failed"), lc.PrinterCertificateError("Camera certificate mismatch"))
        for error in refused:
            with patch.object(lc, "main", side_effect=error):
                message = lc.cli()
            self.assertTrue(message.startswith("Printer certificate refused: "), message)
            self.assertIn("BAMBU_TLS_INSECURE=1", message)
        with patch.object(lc, "main", side_effect=ConnectionRefusedError(111, "Connection refused")):
            self.assertTrue(lc.cli().startswith("No live frame"))
        with patch.object(lc, "main"):
            self.assertIsNone(lc.cli())

    def test_scripts_run_standalone(self, snap):
        # both entry points import the shared code when run as scripts, and fail without a traceback
        for script in ("lan_camera.py", "mac_lan_camera.py"):
            r = subprocess.run([sys.executable, str(SCRIPTS / script), "unused.jpg"], capture_output=True, text=True, timeout=30,
                               env={k: v for k, v in os.environ.items() if k in ("PATH", "HOME", "SYSTEMROOT", "USERPROFILE")})
            self.assertEqual(r.returncode, 1, r.stderr)
            self.assertIn("No live frame", r.stderr)
            self.assertNotIn("Traceback", r.stderr)


@patch.object(lc.socket, "create_connection")
@patch.object(ssl.SSLContext, "wrap_socket", autospec=True)
class LanCameraTls(unittest.TestCase):
    def test_insecure_skips_verification_and_pin(self, wrap, connect):
        tls = wrap.return_value.__enter__.return_value
        tls.getpeercert.return_value = b"any certificate"
        tls.sendall.side_effect = OSError("stop after the first request")
        err = io.StringIO()
        with patch.object(lc, "camera_context") as verified, redirect_stderr(err), self.assertRaisesRegex(OSError, "stop"):
            lc.snapshot("192.168.1.7", "", "code", "", True)
        verified.assert_not_called()  # no 8883 check
        connect.assert_called_once_with(("192.168.1.7", 322), timeout=4)
        self.assertEqual(wrap.call_args.args[0].verify_mode, ssl.CERT_NONE)
        tls.sendall.assert_called_once()  # no pin stopped the request
        self.assertEqual(err.getvalue().strip(), "WARNING: printer TLS verification is OFF (BAMBU_TLS_INSECURE=1); "
                         "the access code can be intercepted on this network.")

    def test_secure_path_still_pins(self, wrap, connect):
        tls = wrap.return_value.__enter__.return_value
        tls.getpeercert.return_value = b"other"
        ctx = MagicMock()
        ctx.wrap_socket.return_value.__enter__.return_value = tls
        err = io.StringIO()
        with patch.object(lc, "camera_context", return_value=(ctx, b"expected")) as verified, redirect_stderr(err), \
                self.assertRaisesRegex(lc.PrinterCertificateError, "certificate mismatch"):
            lc.snapshot("192.168.1.7", "selected", "code", "/ca.pem")
        verified.assert_called_once_with("192.168.1.7", "selected", "/ca.pem")
        tls.sendall.assert_not_called()
        self.assertEqual(err.getvalue(), "")


def rtp(payload, seq=0):
    """One interleaved RTP packet on channel 0 with the marker bit set."""
    packet = bytes([0x80, 0x80 | 96]) + seq.to_bytes(2, "big") + bytes(8) + payload
    return b"$\x00" + len(packet).to_bytes(2, "big") + packet


class FfmpegPath(unittest.TestCase):
    """The server passes the ffmpeg it resolved (absolute on Windows) as BAMBU_FFMPEG."""

    def test_decode_uses_bambu_ffmpeg(self):
        jpeg = MagicMock(stdout=b"\xff\xd8jpeg\xff\xd9")
        exe = r"C:\ffmpeg\bin\ffmpeg.exe"
        # POSIX may fall back to "ffmpeg" (execvp never searches the working folder); Windows only runs BAMBU_FFMPEG
        for platform, env, want in (("win32", {"BAMBU_FFMPEG": exe}, exe), ("linux", {"BAMBU_FFMPEG": exe}, exe), ("linux", {}, "ffmpeg")):
            with patch.dict(os.environ, env, clear=True), patch.object(lc.sys, "platform", platform), \
                    patch.object(lc.subprocess, "run", return_value=jpeg) as run:
                self.assertEqual(lc.decode(io.BytesIO(rtp(b"\x65key")), "", time.monotonic() + 5), jpeg.stdout)
            self.assertEqual(run.call_args.args[0][0], want)

    def test_windows_without_bambu_ffmpeg_starts_nothing(self):
        for env in ({}, {"BAMBU_FFMPEG": ""}):
            with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {**ENV, **env}, clear=True), \
                    patch.object(lc.sys, "platform", "win32"), patch.object(sys, "argv", ["lan_camera.py", os.path.join(folder, "f.jpg")]), \
                    patch.object(lc, "snapshot") as snap, patch.object(lc.subprocess, "run") as run:
                message = lc.cli()
                # decode itself never falls back to a bare ffmpeg on Windows either
                with self.assertRaisesRegex(FileNotFoundError, "ffmpeg.exe not found on PATH"):
                    lc.decode(io.BytesIO(rtp(b"\x65key")), "", time.monotonic() + 5)
            self.assertTrue(message.startswith("No live frame (ffmpeg.exe not found on PATH)"), message)
            snap.assert_not_called()
            run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
