"""Test E: do rays from the two balls agree? (and which focal length makes them agree best)

    python stereo_check.py frames_dir rims.json ball_diameter_cm frame_idx [frame_idx ...]

For a trial focal length f: place both balls from their rims, unwrap each into a panorama in the
SAME camera-aligned frame, match SIFT features between the two panoramas, and triangulate each
match from the two reflected rays. Rays from a correct calibration nearly intersect (small
'gap'); a wrong f or a wrong sphere position makes them miss each other.
"""
import json, sys
import cv2
import numpy as np
import unwrap as U

N = U.normalize


def surface_points(cam, centre, radius, v, iters=12):
    """Mirror point P and camera ray d for outgoing direction v (same maths as unwrap.py)."""
    d = np.broadcast_to(N(centre), v.shape)
    for _ in range(iters):
        n = N(v - d)
        p = centre + radius * n
        d = N(p)
    return p


def pano_dirs(width, lon_rng=(-110, 110), lat_rng=(-55, 35)):
    lon = np.radians(np.arange(lon_rng[0], lon_rng[1], 0.2))
    lat = np.radians(np.arange(lat_rng[0], lat_rng[1], 0.2))
    lon, lat = np.meshgrid(lon, lat)
    # centre of panorama = back toward the camera (-z); lat>0 is up (-y)
    v = np.stack([np.cos(lat) * np.sin(lon), -np.sin(lat), -np.cos(lat) * np.cos(lon)], -1)
    return v, lon, lat


def tri(p1, v1, p2, v2):
    w = p1 - p2
    a, b, c = (v1 * v1).sum(-1), (v1 * v2).sum(-1), (v2 * v2).sum(-1)
    d, e = (v1 * w).sum(-1), (v2 * w).sum(-1)
    den = a * c - b * b
    s = (b * e - c * d) / den
    t = (a * e - b * d) / den
    q1, q2 = p1 + s[:, None] * v1, p2 + t[:, None] * v2
    return (q1 + q2) / 2, np.linalg.norm(q1 - q2, axis=1), s, t


def run(img, rims, diam_cm, f35, scale):
    H, W = img.shape[:2]
    f = f35 * W * 1.25 / 43.2666           # 16:9 crop of a 4:3 sensor, full width kept
    cam = (f, (W - 1) / 2, (H - 1) / 2)
    R = diam_cm / 2
    cents = []
    for s in rims:
        t = np.linspace(0, 2 * np.pi, 60, endpoint=False)
        pts = np.c_[s["cx"] * scale + s["r"] * scale * np.cos(t), s["cy"] * scale + s["r"] * scale * np.sin(t)]
        cents.append(U.fit_sphere(pts, cam, R))
    v, lon, lat = pano_dirs(0)
    pans = [U.sample_directions(img, cam, c, R, v) for c in cents]
    sift = cv2.SIFT_create(4000)
    g = [cv2.cvtColor(p, cv2.COLOR_BGR2GRAY) for p in pans]
    k = [sift.detectAndCompute(x, None) for x in g]
    bf = cv2.BFMatcher()
    m = bf.knnMatch(k[0][1], k[1][1], k=2)
    good = [a for a, b in m if a.distance < 0.75 * b.distance]
    pa = np.array([k[0][0][a.queryIdx].pt for a in good]); pb = np.array([k[1][0][a.trainIdx].pt for a in good])
    # keep matches whose angular offset is small and that sit on real (non-black) pixels
    ang = np.hypot(*(pa - pb).T) * 0.2
    ok = ang < 40
    pa, pb = pa[ok], pb[ok]

    def vdir(p):
        x = np.clip(np.round(p[:, 0]).astype(int), 0, v.shape[1] - 1)
        y = np.clip(np.round(p[:, 1]).astype(int), 0, v.shape[0] - 1)
        return v[y, x]
    va, vb = vdir(pa), vdir(pb)
    p1 = surface_points(cam, cents[0], R, va); p2 = surface_points(cam, cents[1], R, vb)
    x, gap, s, t = tri(p1, va, p2, vb)
    front = (s > 0) & (t > 0)
    depth = np.linalg.norm(x - (cents[0] + cents[1]) / 2, axis=1)
    sel = front & (depth < 600) & (depth > 5)
    return dict(f=f, cents=cents, n=int(len(good)), n_ok=int(sel.sum()), gap=gap[sel], depth=depth[sel], pa=pa[sel], pb=pb[sel])


if __name__ == "__main__":
    frames, rims_path, diam = sys.argv[1], sys.argv[2], float(sys.argv[3])
    rows = json.load(open(rims_path))
    for idx in map(int, sys.argv[4:]):
        img = cv2.imread(f"{frames}/c_{idx + 1:03d}.jpg")
        scale = img.shape[1] / 3840
        print(f"--- frame {idx}")
        for f35 in (22, 24, 26, 28, 30, 32, 34, 36, 40):
            r = run(img, rows[idx]["spheres"], diam, f35, scale)
            c0, c1 = r["cents"]
            gm = np.median(r["gap"]) if r["n_ok"] else float("nan")
            rel = np.median(r["gap"] / r["depth"]) if r["n_ok"] else float("nan")
            print(f"f35={f35:2d} f={r['f']:.0f}px  d_L={np.linalg.norm(c0):5.1f} d_R={np.linalg.norm(c1):5.1f} cm  "
                  f"baseline={np.linalg.norm(c1 - c0):5.1f} cm  matches={r['n_ok']:4d}  "
                  f"median gap={gm:5.2f} cm  gap/depth={rel*100:5.2f}%  median depth={np.median(r['depth']) if r['n_ok'] else 0:5.0f} cm")
