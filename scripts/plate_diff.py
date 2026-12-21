#!/usr/bin/env python3
"""Compare a live chamber frame with a saved frame of the empty plate at the same bed height.

Blurs both, matches brightness, and averages the difference over a block grid inside the plate region.
Blocks that differ well beyond the frame's own noise are reported with boxes drawn on the live frame.
A match is evidence, not proof: the agent still judges the frame (a part the same colour as the plate,
in the same light, can hide). Pillow only.

usage: plate_diff.py REFERENCE[,REFERENCE...] LIVE OUT.png [--roi-top 0.58] [--block 40]
With several references of the empty plate (saved at different times), blocks that already differ between
them (rods, reflections, where the toolhead parks) get a higher bar, and the live frame is compared with
the closest reference.
prints JSON: {"ok": true, "changed": [[x0,y0,x1,y1,score], ...], "noise": n, "threshold": t, "max": m}
"""
import argparse, json, statistics, sys
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageStat


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("reference"); ap.add_argument("live"); ap.add_argument("out")
    ap.add_argument("--roi-top", type=float, default=0.58, help="compare from this fraction of the height down (the plate)")
    ap.add_argument("--block", type=int, default=40, help="block size in live-frame pixels")
    ap.add_argument("--min-threshold", type=float, default=14.0)
    ap.add_argument("--plate-margin", type=float, default=25.0)
    ap.add_argument("--edge-limit", type=float, default=12.0)
    a = ap.parse_args()

    live = Image.open(a.live).convert("RGB")
    refs = [Image.open(r).convert("RGB") for r in a.reference.split(",") if r]
    refs = [r if r.size == live.size else r.resize(live.size) for r in refs]
    W, H = live.size
    k = 4  # work at quarter size: faster, and sensor noise averages out
    w, h = W // k, H // k
    top = int(h * a.roi_top)

    def prep(im):
        # local contrast: subtract a heavy blur so exposure and light changes cancel and edges (parts) stay
        g = im.convert("L").resize((w, h)).filter(ImageFilter.GaussianBlur(1.5))
        bg = g.filter(ImageFilter.GaussianBlur(10))
        hp = ImageChops.add(ImageChops.subtract(g, bg, 1, 128), ImageChops.subtract(bg, g, -1, 0), 1, 0)
        st = ImageStat.Stat(hp.crop((0, top, w, h)))
        sd = max(1.0, st.stddev[0])
        return hp.point(lambda v: max(0, min(255, int(128 + (v - st.mean[0]) * 20 / sd))))

    lg = prep(live)
    rgs = [prep(r) for r in refs]
    diffs = [ImageChops.difference(lg, rg) for rg in rgs]
    # how much each block varies between the empty references themselves
    pair_diffs = [ImageChops.difference(rgs[i], rgs[j]) for i in range(len(rgs)) for j in range(i + 1, len(rgs))]
    # only compare where the reference shows plate: darker than the walls and rods around it, and away from
    # strong edges (plate border, rods)
    raw = refs[0].convert("L").resize((w, h)).filter(ImageFilter.GaussianBlur(1.5))
    edges = raw.filter(ImageFilter.FIND_EDGES).filter(ImageFilter.MaxFilter(5))
    crop = raw.crop((0, top, w, h))
    pixels = crop.get_flattened_data() if hasattr(crop, "get_flattened_data") else crop.getdata()
    plate_level = statistics.median(pixels)
    b = max(4, a.block // k)
    scores, floors = [], {}
    for y in range(top, h - b + 1, b):
        for x in range(0, w - b + 1, b):
            cell = (x, y, x + b, y + b)
            if ImageStat.Stat(raw.crop(cell)).mean[0] > plate_level + a.plate_margin:
                continue  # brighter than the plate: wall, rod or sticker
            if ImageStat.Stat(edges.crop(cell)).mean[0] > a.edge_limit:
                continue
            score = min(ImageStat.Stat(d.crop(cell)).mean[0] for d in diffs)  # the closest reference
            floors[(x, y)] = max([ImageStat.Stat(d.crop(cell)).mean[0] for d in pair_diffs] or [0.0])
            scores.append(((x, y), score))
    vals = [s for _, s in scores]
    noise = statistics.median(vals) if vals else 0.0
    spread = statistics.median([abs(v - noise) for v in vals]) if vals else 0.0
    threshold = max(a.min_threshold, noise + 6 * spread)
    changed = [[x * k, y * k, (x + b) * k, (y + b) * k, round(s, 1)] for (x, y), s in scores
               if s > threshold and s > 1.3 * floors[(x, y)] + 4]

    out = live.copy()
    d = ImageDraw.Draw(out)
    d.line([(0, top * k), (W, top * k)], fill=(80, 160, 255), width=2)
    for (x, y), _ in scores:
        d.rectangle([x * k, y * k, (x + b) * k, (y + b) * k], outline=(60, 90, 60), width=1)
    for x0, y0, x1, y1, _ in changed:
        d.rectangle([x0, y0, x1, y1], outline=(255, 40, 40), width=3)
    out.save(a.out)
    print(json.dumps({"ok": True, "changed": changed, "noise": round(noise, 2), "threshold": round(threshold, 2),
                      "max": round(max(vals), 1) if vals else 0,
                      "compared_blocks": len(scores), "references": len(refs)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
