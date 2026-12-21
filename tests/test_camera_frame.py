import io
import json
import os
import ssl
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch

from scripts import camera_frame as cf

ARGV = ["camera_frame.py", "192.168.1.7", "out.jpg"]


def peer(cn):
    return {"subject": ((("countryName", "CN"),), (("commonName", cn),))}


@patch.object(cf.socket, "create_connection")
@patch.object(cf.FTPS, "getresp", return_value="220 ready")
@patch.object(cf.FTPS, "prot_p")
@patch.object(cf.FTPS, "login")
class CameraFrameTls(unittest.TestCase):
    def test_connect_requires_ca_and_serial(self, login, prot, welcome, connect):
        for serial, cafile in (("", "/ca.pem"), ("selected", ""), (None, None)):
            with self.assertRaisesRegex(ValueError, "BAMBU_TLS_INSECURE=1"):
                cf.connect("192.168.1.7", "code", serial, cafile)
        for env in ({"BAMBU_PRINTER_CA": "/ca.pem"}, {"BAMBU_CAMERA_EXPECTED_SERIAL": "selected"}):
            out = io.StringIO()
            with patch.dict(os.environ, env, clear=True), patch.object(sys, "argv", ARGV), redirect_stdout(out):
                self.assertEqual(cf.main(), 1)
            self.assertFalse(json.loads(out.getvalue())["ok"])
        connect.assert_not_called()
        login.assert_not_called()

    @patch.object(ssl.SSLContext, "load_verify_locations")
    @patch.object(ssl.SSLContext, "wrap_socket", autospec=True)
    def test_wrong_serial_stops_before_login(self, wrap, load, login, prot, welcome, connect):
        wrap.return_value.getpeercert.return_value = peer("other")
        with self.assertRaises(ssl.SSLError) as caught:
            cf.connect("192.168.1.7", "code", "selected", "/ca.pem")
        self.assertRegex(str(caught.exception), '^Printer certificate is for "other", expected serial selected\\. ')
        login.assert_not_called()
        # Python 3.13+ default contexts reject the legacy X1C CA (no keyUsage): keep the explicit context
        context = wrap.call_args.args[0]
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertFalse(context.verify_flags & ssl.VERIFY_X509_STRICT)
        load.assert_called_once_with("/ca.pem")

    @patch.object(ssl.SSLContext, "load_verify_locations")
    @patch.object(ssl.SSLContext, "wrap_socket", autospec=True)
    def test_right_serial_logs_in(self, wrap, load, login, prot, welcome, connect):
        wrap.return_value.getpeercert.return_value = peer("selected")
        cf.connect("192.168.1.7", "code", "selected", "/ca.pem")
        login.assert_called_once_with("bblp", "code")

    @patch.object(ssl.SSLContext, "wrap_socket", autospec=True)
    def test_insecure_flag_warns(self, wrap, login, prot, welcome, connect):
        err = io.StringIO()
        with redirect_stderr(err):
            cf.connect("192.168.1.7", "code", "", "", insecure=True)
        self.assertIn("WARNING: printer TLS verification is OFF (BAMBU_TLS_INSECURE=1)", err.getvalue())
        self.assertEqual(wrap.call_args.args[0].verify_mode, ssl.CERT_NONE)
        login.assert_called_once_with("bblp", "code")
        with patch.object(cf, "connect", side_effect=ValueError("stop")) as stub, \
                patch.dict(os.environ, {"BAMBU_TLS_INSECURE": "1"}, clear=True), \
                patch.object(sys, "argv", ARGV), redirect_stdout(io.StringIO()):
            self.assertEqual(cf.main(), 1)
        self.assertTrue(stub.call_args.args[4])


if __name__ == "__main__":
    unittest.main()
