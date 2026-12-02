"""Tests E1/E3/E4: triangulate the two checkerboards seen in both mirror balls.

    python board_check.py photo.jpg ball_diameter_cm [--f35 26]

Board: 6 x 8 inner corners, 25 mm squares (letter paper). Finds the board in a perspective
unwrap of each ball, turns every corner into a reflected ray, triangulates, and reports
  - planarity of each board (mm RMS)
  - measured square size (mm, should be 25)
  - angle between the two boards (should be what you built: 90 deg if perpendicular)
for a sweep of focal lengths, so you can see which f the data prefers.
"""
import argparse, json, sys
import cv2
import numpy as np
import unwrap as U
import calib_check as C
from stereo_check import surface_points, tri

N = U.normalize
PATTERN = (6, 8)          # inner corners (cols, rows) as printed
SQUARE_CM = 2.5


def view_geometry(centre, yaw, pitch, fov, size):
    right, up, forward = U.sphere_frame(centre)
    y, p = np.radians(yaw), np.radians(pitch)
    look = np.cos(p) * (np.cos(y) * forward + np.sin(y) * right) + np.sin(p) * up
    v_right = np.cos(y) * right - np.sin(y) * forward
    v_up = np.cross(v_right, look)
    return look, v_right, v_up, np.tan(np.radians(fov) / 2)


def pixel_dirs(px, geo, size):
    look, v_right, v_up, half = geo
    u = ((px[:, 0] + 0.5) / size * 2 - 1) * half
    w = -((px[:, 1] + 0.5) / size * 2 - 1) * half
    return N(look + u[:, None] * v_right + w[:, None] * v_up)


def view_maps(cam, centre, R, yaw, pitch, fov, size, iters=12):
    """Same unwrap as U.perspective, but return where each view pixel came from in the photo."""
    f, cx, cy = cam
    right, up, forward = U.sphere_frame(centre)
    y, p = np.radians(yaw), np.radians(pitch)
    look = np.cos(p) * (np.cos(y) * forward + np.sin(y) * right) + np.sin(p) * up
    v_right = np.cos(y) * right - np.sin(y) * forward
    v_up = np.cross(v_right, look)
    half = np.tan(np.radians(fov) / 2)
    t = ((np.arange(size) + 0.5) / size * 2 - 1) * half
    u, w = np.meshgrid(t, -t)
    v = N(look + u[..., None] * v_right + w[..., None] * v_up)
    d = np.broadcast_to(N(centre), v.shape)
    for _ in range(iters):
        n = N(v - d); pnt = centre + R * n; d = N(pnt)
    return (f * pnt[..., 0] / pnt[..., 2] + cx).astype(np.float32), (f * pnt[..., 1] / pnt[..., 2] + cy).astype(np.float32)


def find_boards(img, cam, centre, R, size=900, fov=80):
    """Search yaw/pitch for chessboards. Returns list of dict(corners_px, geo, centroid_dir)."""
    found = []
    flags = 0
    for pitch in range(-75, 16, 15):
        for yaw in range(-30, 121, 15):
            mx, my = view_maps(cam, centre, R, yaw, pitch, fov, size)
            g = cv2.cvtColor(cv2.remap(img, mx, my, cv2.INTER_LINEAR), cv2.COLOR_BGR2GRAY)
            if (g > 0).mean() < 0.6:
                continue
            for pat in (PATTERN,):
                ok, c = cv2.findChessboardCornersSB(g, pat, flags)
                if ok:
                    geo = view_geometry(centre, yaw, pitch, fov, size)
                    cc = c.reshape(-1, 2)
                    d = pixel_dirs(cc, geo, size).mean(0)
                    ix = np.clip(np.round(cc[:, 0]).astype(int), 0, size - 1); iy = np.clip(np.round(cc[:, 1]).astype(int), 0, size - 1)
                    photo_px = np.c_[mx[iy, ix], my[iy, ix]]
                    found.append(dict(c=cc, px=photo_px, pat=pat, d=N(d), yaw=yaw, pitch=pitch))
    # de-duplicate by direction of the board centroid
    uniq = []
    for f in found:
        if all(np.degrees(np.arccos(np.clip(f["d"] @ u["d"], -1, 1))) > 12 for u in uniq):
            uniq.append(f)
    return uniq


def grid_orderings(pat):
    """All 8 ways the detector might have numbered the same grid (flip / rotate)."""
    cols, rows = pat
    idx = np.arange(cols * rows).reshape(rows, cols)
    out = []
    for k in range(4):
        m = np.rot90(idx, k)
        out.append(m.ravel()); out.append(m[:, ::-1].ravel())
    return out


def match_boards(bl, br):
    """Pair each board seen in ball L with the same board in ball R (by view direction)."""
    pairs = []
    for a in bl:
        best = max(br, key=lambda b: a["d"] @ b["d"]) if br else None
        if best is not None and a["d"] @ best["d"] > np.cos(np.radians(40)):
            pairs.append((a, best))
    return pairs


def fit_plane(X):
    c = X.mean(0)
    u, s, vt = np.linalg.svd(X - c)
    return c, vt[2], s[2] / np.sqrt(len(X))


def reflect_rays(px, cam, centre, R):
    """Photo pixel -> (point on ball, reflected direction)."""
    d = U.pixel_rays(px, cam)
    b = d @ centre
    disc = b ** 2 - (centre @ centre - R ** 2)
    P = d * (b - np.sqrt(np.maximum(disc, 0)))[:, None]
    n = N(P - centre)
    v = d - 2 * (d * n).sum(1, keepdims=True) * n
    return P, v


def evaluate(img, rims, f35, diam, boards=None):
    H, W = img.shape[:2]
    cam = U.intrinsics(W, H, f35)
    R = diam / 2
    t = np.linspace(0, 2 * np.pi, 60, endpoint=False)
    cents = [U.fit_sphere(np.c_[r["cx"] + r["r"] * np.cos(t), r["cy"] + r["r"] * np.sin(t)], cam, R) for r in rims]
    if boards is None:
        boards = [find_boards(img, cam, c, R) for c in cents]
    res = []
    for a, b in match_boards(*boards):
        if a["pat"] != b["pat"]:
            continue
        pat = a["pat"]
        pa, va = reflect_rays(a["px"], cam, cents[0], R)
        best = None
        for order in grid_orderings(pat):
            pb, vb = reflect_rays(b["px"][order], cam, cents[1], R)
            X, gap, s, t_ = tri(pa, va, pb, vb)
            score = np.median(gap) + 5 * ((s < 0) | (t_ < 0)).mean()
            if best is None or score < best[0]:
                best = (score, X, gap)
        _, X, gap = best
        cols, rows = pat
        G = X.reshape(rows, cols, 3)
        step = np.concatenate([np.linalg.norm(np.diff(G, axis=1), axis=2).ravel(),
                               np.linalg.norm(np.diff(G, axis=0), axis=2).ravel()])
        c0, n, rms = fit_plane(X)
        res.append(dict(centroid=c0, normal=n, planar_mm=rms * 10, square_mm=np.median(step) * 10,
                        gap_mm=np.median(gap) * 10, dist_cm=float(np.linalg.norm(c0))))
    return cents, res, boards


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("photo"); ap.add_argument("diam", type=float)
    ap.add_argument("--f35", type=float, default=None)
    ap.add_argument("--long", type=int, default=2856)
    a = ap.parse_args()
    img, f35 = U.load_photo(a.photo)
    f35 = a.f35 or f35 or 26.0
    s = a.long / img.shape[1]
    img = cv2.resize(img, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    seeds = C.hough_seed(cv2.resize(g, (3840, int(g.shape[0] * 3840 / g.shape[1]))))
    sc = g.shape[1] / 3840
    pair = None
    for i in range(len(seeds)):
        for j in range(i + 1, len(seeds)):
            A, B2 = seeds[i], seeds[j]
            if abs(A[2] - B2[2]) / max(A[2], B2[2]) < 0.25 and abs(A[1] - B2[1]) < 0.35 * A[2]                     and abs(B2[0] - A[0]) > 1.44 * min(A[2], B2[2]):
                if pair is None or A[2] + B2[2] > pair[0][2] + pair[1][2]:
                    pair = (A, B2)
    seeds = [(x * sc, y * sc, r * sc) for x, y, r in pair]
    rims = []
    for sd in seeds:
        (cx, cy, r), inl, rms, fr = C.ransac_circle(C.refine(g, sd))
        rims.append(dict(cx=cx, cy=cy, r=r, rms=rms)); print(f"rim cx={cx:.0f} cy={cy:.0f} r={r:.0f} rms={rms:.1f}px inl={fr:.2f}")
    print(f"image {img.shape[1]}x{img.shape[0]}, EXIF f35={f35}")
    boards = None
    for f in (f35 - 4, f35 - 2, f35, f35 + 2, f35 + 4, f35 + 6):
        cents, res, boards = evaluate(img, rims, f, a.diam, boards)
        print(f"f35={f:4.1f}: d_L={np.linalg.norm(cents[0]):5.1f} d_R={np.linalg.norm(cents[1]):5.1f} cm, boards found={len(res)}")
        for r in res:
            print(f"   board @ {r['dist_cm']:5.1f} cm: planar RMS {r['planar_mm']:.2f} mm, square {r['square_mm']:.1f} mm, ray gap {r['gap_mm']:.1f} mm")
        if len(res) == 2:
            ang = np.degrees(np.arccos(abs(res[0]["normal"] @ res[1]["normal"])))
            print(f"   angle between boards: {ang:.1f} deg")
