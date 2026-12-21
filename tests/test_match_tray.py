import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/export-presets.py'
MACHINE = 'Bambu Lab X1 0.4 nozzle'


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data))


class MatchTray(unittest.TestCase):
    """--match-type picks filament settings for what an AMS tray says it holds (material + the filament id
    chosen in the AMS slot settings, no RFID): your preset of that id, then Bambu's, then Generic."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        root = Path(self.dir.name)
        sysf = root / 'system/BBL/filament'
        write(sysf / 'pla_base.json', {'name': 'Generic PLA @base', 'instantiation': 'false', 'filament_id': 'GFL99',
                                      'filament_type': ['PLA'], 'nozzle_temperature': ['220']})
        write(sysf / 'pla.json', {'name': 'Generic PLA', 'inherits': 'Generic PLA @base', 'compatible_printers': [MACHINE]})
        write(sysf / 'silk_base.json', {'name': 'Generic PLA Silk @base', 'instantiation': 'false', 'filament_id': 'GFL96',
                                       'filament_type': ['PLA'], 'nozzle_temperature': ['225']})
        write(sysf / 'silk.json', {'name': 'Generic PLA Silk', 'inherits': 'Generic PLA Silk @base', 'compatible_printers': [MACHINE]})
        write(sysf / 'silk_a1.json', {'name': 'Generic PLA Silk @BBL A1', 'inherits': 'Generic PLA Silk @base',
                                     'compatible_printers': ['Bambu Lab A1 0.4 nozzle']})
        write(sysf / 'petg_base.json', {'name': 'Generic PETG @base', 'instantiation': 'false', 'filament_id': 'GFG99',
                                       'filament_type': ['PETG'], 'nozzle_temperature': ['255']})
        write(sysf / 'petg.json', {'name': 'Generic PETG', 'inherits': 'Generic PETG @base', 'compatible_printers': [MACHINE]})
        write(root / 'user/123/filament/my_silk.json', {'name': 'My Silk', 'inherits': 'Generic PLA Silk', 'nozzle_temperature': ['230']})
        self.env = {**os.environ, 'BAMBU_STUDIO_CONFIG': str(root)}
        self.out = root / 'out.json'

    def tearDown(self):
        self.dir.cleanup()

    def match(self, kind, idx, machine=MACHINE):
        r = subprocess.run([sys.executable, SCRIPT, '--match-type', kind, '--match-idx', idx, '--machine', machine,
                            '--filament-out', str(self.out)], capture_output=True, text=True, env=self.env)
        result = json.loads(r.stdout.strip().splitlines()[-1])
        return result, (json.loads(self.out.read_text()) if result['ok'] else None)

    def test_own_preset_of_the_slot_filament_wins(self):
        result, preset = self.match('PLA', 'GFL96')
        self.assertEqual(result['name'], 'My Silk')
        assert preset is not None
        self.assertEqual(preset['nozzle_temperature'], ['230'])
        self.assertNotIn('compatible_printers', preset)

    def test_falls_back_to_generic_for_the_material(self):
        self.assertEqual(self.match('PETG', 'XYZ00')[0]['name'], 'Generic PETG')
        self.assertEqual(self.match('pla', '')[0]['name'], 'Generic PLA')

    def test_presets_for_other_printers_are_skipped(self):
        result, _ = self.match('PLA', 'GFL96', 'Bambu Lab A1 0.4 nozzle')
        self.assertEqual(result['name'], 'Generic PLA Silk @BBL A1')

    def test_unknown_material_reports_no_match(self):
        self.assertFalse(self.match('NYLON-X', '')[0]['ok'])


if __name__ == '__main__':
    unittest.main()
