import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/export-presets.py'


def studio(env, home):
    spec = importlib.util.spec_from_file_location('export_presets', SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    with mock.patch.dict(os.environ, {'HOME': home, **env}, clear=False):
        for k in ('BAMBU_STUDIO_CONFIG', 'BAMBU_STUDIO_BIN'):
            if k not in env:
                os.environ.pop(k, None)
        spec.loader.exec_module(mod)
    return mod.STUDIO


class StudioPath(unittest.TestCase):
    def test_env_override(self):
        with tempfile.TemporaryDirectory() as home:
            self.assertEqual(studio({'BAMBU_STUDIO_CONFIG': '/cfg'}, home), '/cfg')

    def test_forced_standalone_ignores_flatpak(self):
        with tempfile.TemporaryDirectory() as home:
            (Path(home) / '.var/app/com.bambulab.BambuStudio/config/BambuStudio').mkdir(parents=True)
            self.assertEqual(studio({'BAMBU_STUDIO_BIN': '/x/bambu-studio'}, home), os.path.join(home, '.config/BambuStudio'))

    def test_config_beats_forced_standalone(self):
        with tempfile.TemporaryDirectory() as home:
            self.assertEqual(studio({'BAMBU_STUDIO_BIN': '/x/bs', 'BAMBU_STUDIO_CONFIG': '/cfg'}, home), '/cfg')

    def test_flatpak_when_present(self):
        with tempfile.TemporaryDirectory() as home:
            flat = Path(home) / '.var/app/com.bambulab.BambuStudio/config/BambuStudio'
            flat.mkdir(parents=True)
            self.assertEqual(studio({}, home), str(flat))

    def test_native_otherwise(self):
        with tempfile.TemporaryDirectory() as home:
            self.assertEqual(studio({}, home), os.path.join(home, '.config/BambuStudio'))


if __name__ == '__main__':
    unittest.main()
