#!/usr/bin/env python3
"""Edit a single-object STL or 3MF: scale, rotate, lay flat, mirror, extend the base.

usage: edit_model.py MODEL --ops JSON [--out OUT.stl] [--preview OUT.png]

`--ops` is a JSON array of operations applied in order. Each operation is an object with one
of the following keys (matching the edit_model MCP tool):

  {"scale_percent": 150}            uniform scale to 150% (or [150, 100, 100] per axis)
  {"scale_to_mm": {"x": 30}}        uniform scale so the x size is 30 mm (one axis keeps
                                    proportions; all three scale each axis independently)
  {"rotate_deg": [rx, ry, rz]}      rotate about X, then Y, then Z (degrees)
  {"lay_flat": "largest_face"}      rotate the largest coplanar face group to the bed
  {"mirror": "x" | "y" | "z"}       mirror across a plane through the origin (winding kept)
  {"extend_base_mm": 5}             add a solid slab under the lowest Z footprint

The model is always re-centred on X/Y and dropped to Z=0 at the end. Writes a binary STL and
prints a JSON report (size, triangle count, volume, before/after preview). Pure Python + Pillow.
"""
import argparse, json, math, os, struct, sys, zipfile
from collections import defaultdict
import xml.etree.ElementTree as ET

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import analyze_model  # noqa: E402  (reuse load_stl, normal_area, render_panel, 3MF mat helpers)

NS = {"m": "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"}
PNS = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"


class ModelError(Exception):
    pass


# ------------------------------------------------------------------ loading
def load_3mf(path):
    zf = zipfile.ZipFile(path)
    models = {}
    for n in zf.namelist():
        if n.endswith(".model"):
            models["/" + n] = ET.fromstring(zf.read(n))
    root = models.get("/3D/3dmodel.model")
    if root is None:
        raise ModelError("no 3D/3dmodel.model in this 3MF")
    objects = {}
    for fname, x in models.items():
        for o in x.iter(f"{{{NS['m']}}}object"):
            objects[(fname, o.get("id"))] = o

    def tris_of(fname, oid, m, depth=0):
        o = objects.get((fname, oid))
        out = []
        if o is None or depth > 10:
            return out
        mesh = o.find("m:mesh", NS)
        if mesh is not None:
            vs = [(float(v.get("x")), float(v.get("y")), float(v.get("z")))
                  for v in mesh.find("m:vertices", NS)]
            vs = [analyze_model.apply(m, p) for p in vs]
            for t in mesh.find("m:triangles", NS):
                out.append((vs[int(t.get("v1"))], vs[int(t.get("v2"))], vs[int(t.get("v3"))]))
        comps = o.find("m:components", NS)
        if comps is not None:
            for c in comps:
                p = c.get(f"{{{PNS}}}path") or fname
                out += tris_of(p if p.startswith("/") else "/" + p, c.get("objectid"),
                               analyze_model.mul(analyze_model.mat(c.get("transform")), m), depth + 1)
        return out

    def collect_meshes(fname, oid, seen, depth=0):
        o = objects.get((fname, oid))
        if o is None or depth > 10:
            return
        if o.find("m:mesh", NS) is not None:
            seen.add((fname, oid))
        comps = o.find("m:components", NS)
        if comps is not None:
            for c in comps:
                p = c.get(f"{{{PNS}}}path") or fname
                collect_meshes(p if p.startswith("/") else "/" + p, c.get("objectid"), seen, depth + 1)

    tris = []
    meshes = set()
    for item in root.find("m:build", NS):
        oid = item.get("objectid")
        collect_meshes("/3D/3dmodel.model", oid, meshes)
        tris += tris_of("/3D/3dmodel.model", oid, analyze_model.mat(item.get("transform")))
    return tris, len(meshes)


def load_mesh(path):
    low = path.lower()
    if low.endswith(".3mf"):
        tris, n_objects = load_3mf(path)
        if n_objects > 1:
            raise ModelError(
                f"edit_model supports a single-object 3MF; this project has {n_objects} mesh objects. "
                "Export the object you want as a separate STL and edit that.")
        return tris
    if low.endswith(".stl"):
        with open(path, "rb") as f:
            data = f.read()
        tris = analyze_model.load_stl(data)
        if not tris:
            raise ModelError("no triangles found in the STL")
        return tris
    raise ModelError("unsupported file type: pass an .stl or a single-object .3mf")


# ------------------------------------------------------------------ geometry
def bbox(tris):
    xs = [p[0] for t in tris for p in t]
    ys = [p[1] for t in tris for p in t]
    zs = [p[2] for t in tris for p in t]
    return min(xs), min(ys), min(zs), max(xs), max(ys), max(zs)


def signed_volume(tris):
    v = 0.0
    for (ax, ay, az), (bx, by, bz), (cx, cy, cz) in tris:
        v += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)
    return v / 6.0


def center_and_drop(tris):
    x0, y0, z0, x1, y1, _ = bbox(tris)
    cx, cy = (x0 + x1) / 2.0, (y0 + y1) / 2.0
    return [tuple((p[0] - cx, p[1] - cy, p[2] - z0) for p in t) for t in tris]


def scale(tris, sx, sy, sz):
    return [tuple((p[0] * sx, p[1] * sy, p[2] * sz) for p in t) for t in tris]


def _rot_x(a):
    c, s = math.cos(a), math.sin(a)
    return (1, 0, 0, 0, c, -s, 0, s, c)


def _rot_y(a):
    c, s = math.cos(a), math.sin(a)
    return (c, 0, s, 0, 1, 0, -s, 0, c)


def _rot_z(a):
    c, s = math.cos(a), math.sin(a)
    return (c, -s, 0, s, c, 0, 0, 0, 1)


def _mat3(a, b):  # a @ b
    return tuple(sum(a[i * 3 + k] * b[k * 3 + j] for k in range(3)) for i in range(3) for j in range(3))


def _apply3(m, p):
    x, y, z = p
    return (m[0] * x + m[1] * y + m[2] * z, m[3] * x + m[4] * y + m[5] * z, m[6] * x + m[7] * y + m[8] * z)


def rotate(tris, rx, ry, rz):
    m = _mat3(_mat3(_rot_z(math.radians(rz)), _rot_y(math.radians(ry))), _rot_x(math.radians(rx)))
    return [tuple(_apply3(m, p) for p in t) for t in tris]


def _cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def _dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _unit(a):
    l = math.sqrt(_dot(a, a))
    return (a[0] / l, a[1] / l, a[2] / l) if l else (0.0, 0.0, 0.0)


def _rotation_to(a, b):
    """Proper rotation matrix (det +1) that maps unit vector a onto unit vector b."""
    a, b = _unit(a), _unit(b)
    d = _dot(a, b)
    if d > 1 - 1e-9:
        return (1, 0, 0, 0, 1, 0, 0, 0, 1)
    if d < -1 + 1e-9:
        axis = _unit(_cross(a, (1, 0, 0) if abs(a[0]) < 0.9 else (0, 1, 0)))
        return _rot_axis(axis, math.pi)
    c = _unit(_cross(a, b))
    s = math.sqrt(1 - d * d)
    x, y, z = c
    # Rodrigues for a unit axis: R = I + sin*K + (1-cos)*K^2  (sin = |a x b| = s, cos = d)
    K = (0, -z, y, z, 0, -x, -y, x, 0)
    K2 = _mat3(K, K)
    return tuple((1 if i == j else 0) + s * K[i * 3 + j] + (1 - d) * K2[i * 3 + j]
                 for i in range(3) for j in range(3))


def _rot_axis(axis, ang):
    x, y, z = axis
    c, s = math.cos(ang), math.sin(ang)
    t = 1 - c
    return (t * x * x + c, t * x * y - s * z, t * x * z + s * y,
            t * x * y + s * z, t * y * y + c, t * y * z - s * x,
            t * x * z - s * y, t * y * z + s * x, t * z * z + c)


def _edge(t):
    def k(p):
        return tuple(round(c, 6) for c in p)
    return tuple(sorted((k(t[0]), k(t[1])))), tuple(sorted((k(t[1]), k(t[2])))), tuple(sorted((k(t[2]), k(t[0]))))


def largest_face_group(tris):
    """Return the connected component of coplanar triangles with the largest area."""
    n = len(tris)
    norms = [analyze_model.normal_area(t)[0] for t in tris]
    areas = [analyze_model.normal_area(t)[1] for t in tris]
    edges = defaultdict(list)
    for i, t in enumerate(tris):
        for e in _edge(t):
            edges[e].append(i)
    visited = [False] * n
    best, best_area = None, 0.0
    for i in range(n):
        if visited[i] or areas[i] == 0:
            continue
        comp, area, stack = [], 0.0, [i]
        visited[i] = True
        while stack:
            j = stack.pop()
            comp.append(j)
            area += areas[j]
            for e in _edge(tris[j]):
                for k in edges[e]:
                    if not visited[k] and areas[k] > 0 and _dot(norms[j], norms[k]) > 1 - 1e-6:
                        visited[k] = True
                        stack.append(k)
        if area > best_area:
            best, best_area = comp, area
    return best, best_area


def lay_flat(tris):
    group, area = largest_face_group(tris)
    if not group:
        return tris, 0.0
    n = _unit(tuple(sum(analyze_model.normal_area(tris[i])[0][j] * analyze_model.normal_area(tris[i])[1]
                        for i in group) for j in range(3)))
    m = _rotation_to(n, (0.0, 0.0, -1.0))
    return [tuple(_apply3(m, p) for p in t) for t in tris], area


def mirror(tris, axis):
    idx = {"x": 0, "y": 1, "z": 2}[axis]
    out = []
    for t in tris:
        a = list(t[0]); b = list(t[1]); c = list(t[2])
        a[idx] = -a[idx]; b[idx] = -b[idx]; c[idx] = -c[idx]
        out.append((tuple(a), tuple(c), tuple(b)))  # reverse winding to keep normals outward
    return out


def extend_base(tris, thickness):
    """Extrude the lowest-Z footprint outline down by `thickness` mm. Returns (new_tris, footprint_area)."""
    zmin = min(p[2] for t in tris for p in t)
    eps = 1e-4

    def k(p):
        return tuple(round(c, 6) for c in p)

    # Remove the existing down-facing faces at the bottom so the slab closes the solid cleanly.
    kept = []
    for t in tris:
        n, _ = analyze_model.normal_area(t)
        if n[2] < -0.5 and max(p[2] for p in t) - zmin < eps:
            continue  # existing bottom face: replaced by the slab
        kept.append(t)
    # Snap to the same rounding the outline uses, so the new walls meet the shell on identical vertices.
    kept = [tuple(k(p) for p in t) for t in kept]
    zmin = round(zmin, 6)
    # The opened shell's boundary edges at the bottom plane are the footprint outline.
    edges = defaultdict(int)
    for t in kept:
        for a, b in ((t[0], t[1]), (t[1], t[2]), (t[2], t[0])):
            edges[tuple(sorted((k(a), k(b))))] += 1
    outline = set()
    for ek, cnt in edges.items():
        if cnt == 1 and abs(ek[0][2] - zmin) < eps and abs(ek[1][2] - zmin) < eps:
            outline.add(ek)
    if not outline:
        return None, 0.0
    adj = defaultdict(list)
    for a, b in outline:
        adj[a].append(b)
        adj[b].append(a)
    loops, seen = [], set()
    for start in list(adj):
        if start in seen:
            continue
        loop, prev, cur = [start], None, start
        while True:
            nxts = [x for x in adj[cur] if x != prev]
            if not nxts:
                break
            nxt = nxts[0]
            if nxt == start:
                break
            loop.append(nxt)
            seen.add(nxt)
            prev, cur = cur, nxt
        if len(loop) >= 3:
            loops.append(loop)
    # Rebuild the footprint as polygons with holes (a ring's inner loop is a hole, not a second solid), then
    # wall every loop with the solid on its inside and cap the bottom with a constrained triangulation, which
    # is correct for concave outlines too.
    try:
        import shapely
        from shapely.geometry import Polygon
        if not hasattr(shapely, "constrained_delaunay_triangles"):
            raise ImportError
    except ImportError:
        return _extend_single_convex(kept, loops, zmin, thickness)
    rings = [Polygon([(p[0], p[1]) for p in loop]) for loop in loops]
    rings = [r for r in rings if r.is_valid and r.area > 1e-9]
    rings.sort(key=lambda r: -r.area)
    depth = [sum(1 for o in rings if o is not r and o.area > r.area and o.contains(r.representative_point())) for r in rings]
    polys = []
    for i, r in enumerate(rings):
        if depth[i] % 2:
            continue  # a hole: handled with its outer ring
        holes = [h for j, h in enumerate(rings) if depth[j] == depth[i] + 1 and r.contains(h.representative_point())]
        polys.append(shapely.geometry.polygon.orient(Polygon(r.exterior.coords, [h.exterior.coords for h in holes]), 1.0))
    added = []
    area = 0.0
    zbot = zmin - thickness
    for poly in polys:
        area += poly.area
        # exterior counter-clockwise, holes clockwise (orient above): walls face out of the solid either way
        for coords in [list(poly.exterior.coords)] + [list(h.coords) for h in poly.interiors]:
            pts = coords[:-1]
            n = len(pts)
            for i in range(n):
                a, b = pts[i], pts[(i + 1) % n]
                at, bt = (a[0], a[1], zmin), (b[0], b[1], zmin)
                ab, bb = (b[0], b[1], zbot), (a[0], a[1], zbot)
                added.append((at, ab, bt))
                added.append((at, bb, ab))
        for tri in shapely.constrained_delaunay_triangles(poly).geoms:
            c = list(tri.exterior.coords)[:3]
            ccw = (c[1][0] - c[0][0]) * (c[2][1] - c[0][1]) - (c[1][1] - c[0][1]) * (c[2][0] - c[0][0]) > 0
            if ccw:
                c = [c[0], c[2], c[1]]  # bottom cap faces down
            added.append(tuple((x, y, zbot) for x, y in c))
    return kept + added, area


def _signed_area2(loop):
    n = len(loop)
    return sum(loop[i][0] * loop[(i + 1) % n][1] - loop[(i + 1) % n][0] * loop[i][1] for i in range(n))


def _extend_single_convex(kept, loops, zmin, thickness):
    """Without Shapely 2.1: only one convex outline can be capped safely (a fan from one vertex)."""
    if len(loops) != 1:
        return None, 0.0
    loop = loops[0]
    if _signed_area2(loop) < 0:
        loop = loop[::-1]
    n = len(loop)
    for i in range(n):
        a, b, c = loop[i], loop[(i + 1) % n], loop[(i + 2) % n]
        if (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) < -1e-9:
            return None, 0.0  # concave: needs Shapely
    zbot = zmin - thickness
    added = []
    for i in range(n):
        a, b = loop[i], loop[(i + 1) % n]
        at, bt = (a[0], a[1], zmin), (b[0], b[1], zmin)
        ab, bb = (b[0], b[1], zbot), (a[0], a[1], zbot)
        added.append((at, ab, bt))
        added.append((at, bb, ab))
    v0 = (loop[0][0], loop[0][1], zbot)
    for i in range(1, n - 1):
        added.append((v0, (loop[i + 1][0], loop[i + 1][1], zbot), (loop[i][0], loop[i][1], zbot)))
    return kept + added, abs(_signed_area2(loop)) / 2.0


# ------------------------------------------------------------------ operations
def apply_ops(tris, ops):
    warnings = []
    for op in ops:
        if "scale_percent" in op:
            v = op["scale_percent"]
            if isinstance(v, (int, float)):
                s = v / 100.0
                tris = scale(tris, s, s, s)
            else:
                tris = scale(tris, v[0] / 100.0, v[1] / 100.0, v[2] / 100.0)
        elif "scale_to_mm" in op:
            d = op["scale_to_mm"]
            x0, y0, z0, x1, y1, z1 = bbox(tris)
            cur = {"x": x1 - x0, "y": y1 - y0, "z": z1 - z0}
            if len(d) == 3:
                tris = scale(tris, d.get("x", 1) / cur["x"] or 1, d.get("y", 1) / cur["y"] or 1, d.get("z", 1) / cur["z"] or 1)
            elif len(d) == 1:
                axis, target = next(iter(d.items()))
                s = target / cur[axis] if cur[axis] else 1
                tris = scale(tris, s, s, s)
            else:
                raise ModelError("scale_to_mm takes one axis (uniform scale) or all three (non-uniform scale)")
        elif "rotate_deg" in op:
            tris = rotate(tris, *op["rotate_deg"])
        elif "lay_flat" in op:
            tris, area = lay_flat(tris)
            if area == 0:
                warnings.append("lay_flat: no planar face group found; model left as-is")
        elif "mirror" in op:
            tris = mirror(tris, op["mirror"])
        elif "extend_base_mm" in op:
            result, area = extend_base(tris, op["extend_base_mm"])
            if result is None:
                warnings.append("extend_base_mm: no flat bottom footprint found; step skipped")
            else:
                tris = result
        else:
            raise ModelError(f"unknown operation: {sorted(op)}")
    return tris, warnings


def describe_ops(ops):
    out = []
    for op in ops:
        if "scale_percent" in op:
            v = op["scale_percent"]
            out.append(f"scale_percent {v} ({'uniform' if isinstance(v, (int, float)) else 'per-axis'})")
        elif "scale_to_mm" in op:
            out.append(f"scale_to_mm {op['scale_to_mm']}")
        elif "rotate_deg" in op:
            out.append(f"rotate_deg {op['rotate_deg']} (X then Y then Z)")
        elif "lay_flat" in op:
            out.append("lay_flat largest_face")
        elif "mirror" in op:
            out.append(f"mirror {op['mirror']}")
        elif "extend_base_mm" in op:
            out.append(f"extend_base_mm {op['extend_base_mm']}")
    return out


# ------------------------------------------------------------------ output
def write_stl(path, tris):
    # Write a temp sibling, then publish it under the final name without overwriting, so a kill
    # mid-write never leaves a partial .stl at the final name.
    d, name = os.path.split(path)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    tmp = os.path.join(d, ".%s.part-%d-%s" % (name, os.getpid(), os.urandom(4).hex()))
    if os.path.lexists(path):
        raise FileExistsError(path)
    fd = os.open(tmp, flags, 0o644)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(b"\0" * 80)
            f.write(struct.pack("<I", len(tris)))
            for t in tris:
                n, _ = analyze_model.normal_area(t)
                f.write(struct.pack("<3f", *n))
                for p in t:
                    f.write(struct.pack("<3f", *p))
                f.write(struct.pack("<H", 0))
        try:
            os.link(tmp, path)  # fails if path exists: never overwrites
        except (AttributeError, NotImplementedError, PermissionError) as e:
            if isinstance(e, PermissionError) and os.path.lexists(path):
                raise FileExistsError(path)
            # no hard links here: exclusive create plus copy
            ofd = os.open(path, flags, 0o644)
            try:
                with os.fdopen(ofd, "wb") as out, open(tmp, "rb") as src:
                    out.write(src.read())
            except BaseException:
                try:
                    os.unlink(path)
                except OSError:
                    pass
                raise
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def stats(tris):
    x0, y0, z0, x1, y1, z1 = bbox(tris)
    return {
        "size_mm": [round(x1 - x0, 2), round(y1 - y0, 2), round(z1 - z0, 2)],
        "triangles": len(tris),
        "volume_mm3": round(signed_volume(tris), 1),
    }


def make_preview(before, after, out, title):
    W, H = 620, 560
    left = analyze_model.render_panel(before, {}, W, H)
    right = analyze_model.render_panel(after, {}, W, H)
    img = Image.new("RGB", (2 * W, H + 56), (24, 26, 30))
    img.paste(left, (0, 56), left)
    img.paste(right, (W, 56), right)
    d = ImageDraw.Draw(img)
    d.text((16, 12), title, fill=(235, 235, 235))
    d.text((16, 32), "left: input   right: edited", fill=(190, 190, 190))
    img.save(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("--ops", default="[]", help="JSON array of operations, in order")
    ap.add_argument("--out", help="output STL path (default: input with _edited suffix)")
    ap.add_argument("--preview", help="optional before/after PNG preview path")
    a = ap.parse_args()

    try:
        ops = json.loads(a.ops)
        if not isinstance(ops, list):
            raise ModelError("--ops must be a JSON array")
        tris = load_mesh(a.model)
        if not tris:
            raise ModelError("no triangles found")
        before = tris
        b_stats = stats(tris)
        edited, warnings = apply_ops(tris, ops)
        edited = center_and_drop(edited)
        a_stats = stats(edited)
        if a_stats["size_mm"] == [0.0, 0.0, 0.0]:
            raise ModelError("the edited model has zero size; check scale/rotate values")
        out = a.out
        if not out:
            base = a.model[:-4] if a.model.lower().endswith((".stl", ".3mf")) else a.model
            out = base + "_edited.stl"
        write_stl(out, edited)
        rep = {
            "ok": True,
            "input": a.model,
            "output": out,
            "operations": describe_ops(ops),
            "size_before_mm": b_stats["size_mm"],
            "size_after_mm": a_stats["size_mm"],
            "triangles_before": b_stats["triangles"],
            "triangles_after": a_stats["triangles"],
            "volume_before_mm3": b_stats["volume_mm3"],
            "volume_after_mm3": a_stats["volume_mm3"],
            "warnings": warnings,
        }
        if a.preview:
            make_preview(before, edited, a.preview,
                         f"{b_stats['size_mm']} -> {a_stats['size_mm']} mm   "
                         f"{b_stats['triangles']} -> {a_stats['triangles']} triangles")
            rep["image"] = a.preview
        print(json.dumps(rep))
        return 0
    except ModelError as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        return 1
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
