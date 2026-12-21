import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
try:
    import analyze_model  # noqa: E402  (needs Pillow)
    import edit_model  # noqa: E402
except ImportError:  # same as the other script tests: skip without Pillow
    analyze_model = edit_model = None

try:
    import shapely
    HAS_SHAPELY_CDT = hasattr(shapely, "constrained_delaunay_triangles")
except ImportError:
    HAS_SHAPELY_CDT = False

FIXTURE = Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "x2d-cube20.3mf"


def down_area(tris):
    """Total area of triangles whose normal points down (a flat face resting on the bed)."""
    return sum(analyze_model.normal_area(t)[1] for t in tris if analyze_model.normal_area(t)[0][2] < -0.999)


def min_z(tris):
    return min(p[2] for t in tris for p in t)


def make_cube_3mf(n_objects):
    """A 3MF with `n_objects` 10 mm cubes placed side by side (for the multi-object refusal test)."""
    ns = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    verts = " ".join(f'<vertex x="{x}" y="{y}" z="{z}"/>'
                     for x, y, z in ((0, 0, 0), (0, 10, 0), (10, 10, 0), (10, 0, 0),
                                     (0, 0, 10), (0, 10, 10), (10, 10, 10), (10, 0, 10)))
    tris = ("<triangle v1=\"0\" v2=\"1\" v3=\"2\"/><triangle v1=\"0\" v2=\"2\" v3=\"3\"/>"
            "<triangle v1=\"4\" v2=\"5\" v3=\"6\"/><triangle v1=\"4\" v2=\"6\" v3=\"7\"/>"
            "<triangle v1=\"0\" v2=\"3\" v3=\"5\"/><triangle v1=\"0\" v2=\"5\" v3=\"4\"/>"
            "<triangle v1=\"1\" v2=\"7\" v3=\"6\"/><triangle v1=\"1\" v2=\"6\" v3=\"2\"/>"
            "<triangle v1=\"0\" v2=\"4\" v3=\"7\"/><triangle v1=\"0\" v2=\"7\" v3=\"1\"/>"
            "<triangle v1=\"3\" v2=\"2\" v3=\"6\"/><triangle v1=\"3\" v2=\"6\" v3=\"5\"/>")
    resources = ""
    items = ""
    for i in range(n_objects):
        oid = i + 2
        resources += (f'<object id="{oid}" type="model"><mesh><vertices>{verts}</vertices>'
                      f'<triangles>{tris}</triangles></mesh></object>')
        items += f'<item objectid="{oid}" transform="1 0 0 0 1 0 0 0 1 {i * 15} 0 0"/>'
    model = (f'<?xml version="1.0"?><model unit="millimeter" xmlns="{ns}">'
             f'<resources>{resources}</resources><build>{items}</build></model>')
    return model


@unittest.skipUnless(edit_model, "needs Pillow")
class Geometry(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cube = edit_model.load_mesh(str(FIXTURE))

    def run_ops(self, ops):
        tris, warnings = edit_model.apply_ops(self.cube, ops)
        return edit_model.center_and_drop(tris), warnings

    def test_scale_percent_uniform(self):
        tris, _ = self.run_ops([{"scale_percent": 150}])
        self.assertEqual(edit_model.stats(tris)["size_mm"], [30.0, 30.0, 30.0])
        self.assertEqual(edit_model.stats(tris)["triangles"], 12)
        self.assertAlmostEqual(edit_model.signed_volume(tris), 27000.0, places=1)

    def test_scale_percent_per_axis(self):
        tris, _ = self.run_ops([{"scale_percent": [150, 100, 100]}])
        self.assertEqual(edit_model.stats(tris)["size_mm"], [30.0, 20.0, 20.0])

    def test_scale_to_mm_one_axis_keeps_proportions(self):
        tris, _ = self.run_ops([{"scale_to_mm": {"x": 30}}])
        self.assertEqual(edit_model.stats(tris)["size_mm"], [30.0, 30.0, 30.0])

    def test_scale_to_mm_all_axes(self):
        tris, _ = self.run_ops([{"scale_to_mm": {"x": 30, "y": 20, "z": 10}}])
        self.assertEqual(edit_model.stats(tris)["size_mm"], [30.0, 20.0, 10.0])

    def test_lay_flat_restores_a_flat_face_on_the_bed(self):
        tris, _ = self.run_ops([{"rotate_deg": [30, 25, 10]}, {"lay_flat": "largest_face"}])
        self.assertAlmostEqual(min_z(tris), 0.0, places=4)
        self.assertAlmostEqual(edit_model.signed_volume(tris), 8000.0, places=1)
        self.assertAlmostEqual(down_area(tris), 400.0, places=1)

    def test_mirror_flips_and_keeps_winding(self):
        before = edit_model.center_and_drop(self.cube)
        tris, _ = self.run_ops([{"mirror": "x"}])
        # coordinates are mirrored, winding is kept: volume stays positive and equal in magnitude
        self.assertGreater(edit_model.signed_volume(tris), 0)
        self.assertAlmostEqual(edit_model.signed_volume(tris), edit_model.signed_volume(before), places=1)
        bx = [p[0] for t in before for p in t]
        mx = [p[0] for t in tris for p in t]
        self.assertAlmostEqual(min(mx), -max(bx), places=4)
        self.assertAlmostEqual(max(mx), -min(bx), places=4)

    def test_extend_base_adds_a_solid_slab(self):
        tris, _ = self.run_ops([{"extend_base_mm": 5}])
        self.assertEqual(edit_model.stats(tris)["size_mm"], [20.0, 20.0, 25.0])
        self.assertAlmostEqual(edit_model.signed_volume(tris), 10000.0, places=1)
        self.assertAlmostEqual(min_z(tris), 0.0, places=4)

    def closed(self, tris):
        """Every edge shared by exactly two triangles, in opposite directions (a closed, consistent shell)."""
        from collections import Counter
        k = lambda p: tuple(round(c, 5) for c in p)
        directed = Counter((k(t[i]), k(t[(i + 1) % 3])) for t in tris for i in range(3))
        return all(n == 1 and directed.get((b, a), 0) == 1 for (a, b), n in directed.items())

    @unittest.skipUnless(HAS_SHAPELY_CDT, "needs Shapely 2.1")
    def test_extend_base_keeps_holes_and_concave_outlines(self):
        def prism(outline, holes=(), h=4.0):
            from shapely.geometry import Polygon
            import shapely
            poly = shapely.geometry.polygon.orient(Polygon(outline, list(holes)), 1.0)
            tris = []
            for tri in shapely.constrained_delaunay_triangles(poly).geoms:
                c = list(tri.exterior.coords)[:3]
                if (c[1][0] - c[0][0]) * (c[2][1] - c[0][1]) - (c[1][1] - c[0][1]) * (c[2][0] - c[0][0]) < 0:
                    c = [c[0], c[2], c[1]]
                tris.append(tuple((x, y, h) for x, y in c))
                tris.append(tuple((x, y, 0.0) for x, y in (c[0], c[2], c[1])))
            for ring in [list(poly.exterior.coords)] + [list(r.coords) for r in poly.interiors]:
                for a, b in zip(ring, ring[1:]):
                    tris.append(((a[0], a[1], 0.0), (b[0], b[1], 0.0), (b[0], b[1], h)))
                    tris.append(((a[0], a[1], 0.0), (b[0], b[1], h), (a[0], a[1], h)))
            return tris
        L = prism([(0, 0), (30, 0), (30, 10), (10, 10), (10, 30), (0, 30)])
        square_with_hole = prism([(0, 0), (20, 0), (20, 20), (0, 20)], [[(5, 5), (5, 15), (15, 15), (15, 5)]])
        for tris, footprint in ((L, 500.0), (square_with_hole, 300.0)):
            self.assertTrue(self.closed(tris))
            before = edit_model.signed_volume(tris)
            out, area = edit_model.extend_base(tris, 2.0)
            self.assertAlmostEqual(area, footprint, places=3)
            self.assertAlmostEqual(edit_model.signed_volume(out), before + 2.0 * footprint, places=2)
            self.assertTrue(self.closed(out))

    def test_extend_base_skips_when_no_flat_bottom(self):
        rotated = edit_model.rotate(self.cube, 45, 0, 0)
        tris, warnings = edit_model.apply_ops(rotated, [{"extend_base_mm": 5}])
        self.assertTrue(any("no flat bottom" in w for w in warnings))
        self.assertEqual(len(tris), len(rotated))

    def test_multi_object_3mf_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "two.3mf"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("3D/3dmodel.model", make_cube_3mf(2))
            with self.assertRaises(edit_model.ModelError) as ctx:
                edit_model.load_mesh(str(path))
            self.assertIn("single-object", str(ctx.exception))

    def test_unknown_operation_rejected(self):
        with self.assertRaises(edit_model.ModelError):
            edit_model.apply_ops(self.cube, [{"nonsense": 1}])


@unittest.skipUnless(edit_model, "needs Pillow")
class Cli(unittest.TestCase):
    def run_cli(self, ops, extra=()):
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory) / "edited.stl"
            png = Path(directory) / "preview.png"
            result = subprocess.run(
                [sys.executable, str(Path(__file__).resolve().parents[1] / "scripts" / "edit_model.py"),
                 str(FIXTURE), "--ops", json.dumps(ops), "--out", str(out), "--preview", str(png)] + list(extra),
                capture_output=True, text=True)
            rep = json.loads(result.stdout)
            png_size = png.stat().st_size if png.exists() else 0
            return result, rep, out.exists(), png_size

    def test_cli_scales_and_returns_preview(self):
        result, rep, wrote_stl, png_size = self.run_cli([{"scale_percent": 150}])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(rep["ok"])
        self.assertEqual(rep["size_after_mm"], [30.0, 30.0, 30.0])
        self.assertTrue(wrote_stl)
        self.assertGreater(png_size, 1000)

    def test_cli_reports_clear_error_for_multi_object(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "two.3mf"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("3D/3dmodel.model", make_cube_3mf(2))
            result = subprocess.run(
                [sys.executable, str(Path(__file__).resolve().parents[1] / "scripts" / "edit_model.py"),
                 str(path), "--ops", json.dumps([{"scale_percent": 150}])],
                capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            rep = json.loads(result.stdout)
            self.assertFalse(rep["ok"])
            self.assertIn("single-object", rep["error"])


@unittest.skipUnless(edit_model, "needs Pillow")
class WriteStl(unittest.TestCase):
    TRI = [((0, 0, 0), (1, 0, 0), (0, 1, 0))]

    def test_write_stl_refuses_existing_file(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.stl"
            p.write_bytes(b"old")
            with self.assertRaises(FileExistsError):
                edit_model.write_stl(str(p), self.TRI)
            self.assertEqual(p.read_bytes(), b"old")
            self.assertEqual(os.listdir(d), ["a.stl"])

    @unittest.skipIf(sys.platform == "win32", "POSIX symlinks")
    def test_write_stl_refuses_symlink(self):
        with tempfile.TemporaryDirectory() as d:
            victim = Path(d) / "victim"
            victim.write_bytes(b"keep")
            link = Path(d) / "a.stl"
            link.symlink_to(victim)
            with self.assertRaises(OSError):
                edit_model.write_stl(str(link), self.TRI)
            self.assertEqual(victim.read_bytes(), b"keep")

    def test_write_stl_removes_partial_on_error(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.stl"
            with self.assertRaises(Exception):
                edit_model.write_stl(str(p), [((0, 0, 0), (1, 0, 0), ("x", 1, 0))])
            self.assertFalse(p.exists())
            self.assertEqual(os.listdir(d), [])  # no temp file left

    def test_write_stl_leaves_no_temp_file_on_success(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.stl"
            edit_model.write_stl(str(p), self.TRI)
            self.assertEqual(os.listdir(d), ["a.stl"])
            self.assertEqual(len(p.read_bytes()), 84 + 50)

    def test_write_stl_never_shows_partial_final_file(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.stl"
            seen = []
            orig = edit_model.analyze_model.normal_area
            def boom(t):
                seen.append(p.exists())
                raise RuntimeError("midway")
            edit_model.analyze_model.normal_area = boom
            try:
                with self.assertRaises(RuntimeError):
                    edit_model.write_stl(str(p), self.TRI)
            finally:
                edit_model.analyze_model.normal_area = orig
            self.assertEqual(seen, [False])
            self.assertEqual(os.listdir(d), [])


if __name__ == "__main__":
    unittest.main()
