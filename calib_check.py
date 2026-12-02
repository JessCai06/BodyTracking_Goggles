"""Measure how good a mirror-ball rig is from a video (tests A-C in CALIBRATION_PLAN.md).

    python calib_check.py frames_dir out_dir

frames_dir holds g_###.png (grey) and the same-numbered c_###.jpg (colour, only for overlays).
Writes out_dir/rims.json, out_dir/metrics.json, out_dir/overlay_*.jpg and out_dir/plots.png.
"""
import glob, json, sys
from pathlib import Path

import cv2
import numpy as np


def hough_seed(g):
    s = g.shape[1] / 960
    sm = cv2.GaussianBlur(cv2.resize(g, (960, round(g.shape[0] / s)), interpolation=cv2.INTER_AREA), (5, 5), 1.5)
    c = cv2.HoughCircles(sm, cv2.HOUGH_GRADIENT, dp=1, minDist=150, param1=120, param2=35,
                         minRadius=120, maxRadius=280)
    if c is None:
        return []
    c = (c[0] * s)
    c = c[np.argsort(-c[:, 2])][:6]
    return sorted(c.tolist(), key=lambda t: t[0])


def refine(g, seed, n=360, band=0.12):
    """Radial edge search around a seed circle, robust circle fit on the rim points."""
    cx, cy, r = seed
    gs = cv2.GaussianBlur(g, (0, 0), 2.0).astype(np.float32)
    ang = np.linspace(0, 2 * np.pi, n, endpoint=False)
    rs = np.linspace(r * (1 - band), r * (1 + band), 120)
    X = cx + np.cos(ang)[:, None] * rs[None]
    Y = cy + np.sin(ang)[:, None] * rs[None]
    prof = cv2.remap(gs, X.astype(np.float32), Y.astype(np.float32), cv2.INTER_LINEAR)
    grad = np.abs(np.diff(prof, axis=1))
    k = grad.argmax(1)
    strength = grad.max(1)
    pts = np.stack([X[np.arange(n), k], Y[np.arange(n), k]], 1)
    keep = strength > np.percentile(strength, 40)
    return pts[keep]


def fit_circle(p):
    A = np.c_[2 * p[:, 0], 2 * p[:, 1], np.ones(len(p))]
    b = (p ** 2).sum(1)
    x = np.linalg.lstsq(A, b, rcond=None)[0]
    return x[0], x[1], np.sqrt(x[2] + x[0] ** 2 + x[1] ** 2)


def ransac_circle(p, iters=300, tol=None, rng=np.random.default_rng(0)):
    best = None
    c0 = fit_circle(p)
    tol = tol or 0.012 * c0[2]
    for _ in range(iters):
        s = p[rng.choice(len(p), 3, replace=False)]
        try:
            c = fit_circle(s)
        except np.linalg.LinAlgError:
            continue
        d = np.abs(np.hypot(p[:, 0] - c[0], p[:, 1] - c[1]) - c[2])
        inl = d < tol
        if best is None or inl.sum() > best.sum():
            best = inl
    c = fit_circle(p[best])
    for _ in range(3):
        d = np.abs(np.hypot(p[:, 0] - c[0], p[:, 1] - c[1]) - c[2])
        inl = d < tol
        c = fit_circle(p[inl])
    d = np.hypot(p[inl][:, 0] - c[0], p[inl][:, 1] - c[1]) - c[2]
    return c, p[inl], float(np.sqrt((d ** 2).mean())), float(inl.mean())


def ellipse_ratio(p):
    if len(p) < 20:
        return None
    (_, (a, b), ang) = cv2.fitEllipse(p.astype(np.float32))
    return float(max(a, b) / min(a, b)), float(ang)


def main(frames, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    files = sorted(glob.glob(f"{frames}/g_*.png"))
    rows = []
    for i, f in enumerate(files):
        g = cv2.imread(f, 0)
        seeds = hough_seed(g)
        # keep the two biggest, side by side, roughly equal circles
        pair = None
        for a in range(len(seeds)):
            for b in range(a + 1, len(seeds)):
                A, B = seeds[a], seeds[b]
                if abs(A[2] - B[2]) / max(A[2], B[2]) < 0.2 and abs(A[1] - B[1]) < 0.25 * A[2] \
                        and abs(B[0] - A[0]) > 1.6 * min(A[2], B[2]) * 0.9:
                    pair = (A, B) if pair is None or A[2] + B[2] > pair[0][2] + pair[1][2] else pair
        if pair is None:
            rows.append({"frame": i, "ok": False})
            continue
        row = {"frame": i, "ok": True, "spheres": []}
        for seed in pair:
            pts = refine(g, seed)
            (cx, cy, r), inl, rms, frac = ransac_circle(pts)
            el = ellipse_ratio(inl)
            msk = np.zeros(g.shape, np.uint8)
            cv2.circle(msk, (int(cx), int(cy)), int(r * 0.92), 255, -1)
            sel = g[msk > 0]
            band = np.zeros(g.shape, np.uint8)
            cv2.circle(band, (int(cx), int(cy)), int(r * 1.06), 255, 10)
            cv2.circle(band, (int(cx), int(cy)), int(r * 0.97), 0, -1)
            lap = cv2.Laplacian(cv2.GaussianBlur(g, (0, 0), 1.0), cv2.CV_32F)
            out_band = np.zeros(g.shape, np.uint8)
            cv2.circle(out_band, (int(cx), int(cy)), int(r * 1.35), 255, 40)
            cv2.circle(out_band, (int(cx), int(cy)), int(r * 1.2), 0, -1)
            row["spheres"].append({
                "cx": cx, "cy": cy, "r": r, "rms": rms, "inlier_frac": frac,
                "ellipse_ratio": el[0] if el else None, "ellipse_angle": el[1] if el else None,
                "clip_frac": float((sel >= 250).mean()), "mean": float(sel.mean()),
                "rim_sharp": float(np.abs(lap[band > 0]).mean()),
                "bg_sharp": float(np.abs(lap[out_band > 0]).mean()),
            })
        rows.append(row)
        if i % 40 == 5:
            im = cv2.imread(f.replace("g_", "c_").replace(".png", ".jpg"))
            sc = im.shape[1] / g.shape[1]
            for s in row["spheres"]:
                cv2.circle(im, (int(s["cx"] * sc), int(s["cy"] * sc)), int(s["r"] * sc), (0, 255, 0), 2)
                cv2.drawMarker(im, (int(s["cx"] * sc), int(s["cy"] * sc)), (0, 0, 255), cv2.MARKER_CROSS, 30, 2)
            cv2.imwrite(str(out / f"overlay_{i:03d}.jpg"), im)
    (out / "rims.json").write_text(json.dumps(rows))
    print(f"{sum(r['ok'] for r in rows)}/{len(rows)} frames with two spheres")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
