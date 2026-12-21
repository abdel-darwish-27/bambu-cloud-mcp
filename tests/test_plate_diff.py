import json
import random
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFilter
except ImportError:  # like the other script tests: skip without Pillow
    Image = None

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/plate_diff.py'


def chamber(seed, brightness=1.0):
    """A fake chamber frame: light back wall on top, dark textured plate below, a rod on the right."""
    rnd = random.Random(seed)
    im = Image.new('L', (1168, 720), 0)
    px = im.load()
    for y in range(720):
        for x in range(0, 1168, 2):
            base = 190 if y < 380 else 28
            v = int(max(0, min(255, (base + rnd.randint(-8, 8)) * brightness)))
            px[x, y] = v
            px[x + 1, y] = v
    d = ImageDraw.Draw(im)
    d.rectangle([1100, 0, 1112, 720], fill=int(220 * brightness))
    return im.filter(ImageFilter.GaussianBlur(0.8)).convert('RGB')


@unittest.skipUnless(Image, 'needs Pillow')
class PlateDiff(unittest.TestCase):
    def run_diff(self, ref, live):
        refs = ref if isinstance(ref, list) else [ref]
        with tempfile.TemporaryDirectory() as d:
            paths = []
            for i, im in enumerate(refs):
                paths.append(Path(d) / f'ref{i}.jpg')
                im.save(paths[-1], quality=92)
            l, o = Path(d) / 'live.jpg', Path(d) / 'out.png'
            live.save(l, quality=92)
            p = subprocess.run([sys.executable, SCRIPT, ','.join(map(str, paths)), l, o], capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertTrue(o.exists())
            return json.loads(p.stdout)

    def test_empty_plate_matches_its_reference_even_with_other_exposure(self):
        res = self.run_diff(chamber(1), chamber(2, brightness=1.25))
        self.assertGreater(res['compared_blocks'], 50)
        self.assertEqual(res['changed'], [])

    def test_a_part_on_the_plate_is_boxed(self):
        live = chamber(2)
        ImageDraw.Draw(live).ellipse([600, 560, 660, 600], outline=(225, 220, 205), width=9)
        res = self.run_diff(chamber(1), live)
        self.assertTrue(res['changed'])
        for x0, y0, x1, y1, _ in res['changed']:
            self.assertTrue(x1 > 600 and x0 < 660 and y1 > 560 and y0 < 600, (x0, y0, x1, y1))


    def test_what_varies_between_references_is_ignored(self):
        def with_glint(seed, x):
            im = chamber(seed)
            ImageDraw.Draw(im).rectangle([x, 600, x + 30, 640], fill=(70, 70, 70))  # a faint reflection that moves
            return im
        refs = [with_glint(1, 100), with_glint(3, 140)]
        live = with_glint(2, 120)
        ImageDraw.Draw(live).ellipse([700, 560, 760, 600], outline=(225, 220, 205), width=9)
        single = self.run_diff(refs[0], live)
        self.assertTrue(any(x0 < 180 for x0, *_ in single['changed']))  # one reference: the glint shows up
        res = self.run_diff(refs, live)
        self.assertEqual(res['references'], 2)
        self.assertTrue(res['changed'])
        for x0, y0, x1, y1, _ in res['changed']:
            self.assertTrue(x1 > 700 and x0 < 760, (x0, y0, x1, y1))


if __name__ == '__main__':
    unittest.main()
