"""Automatic mirror-ball finder (OpenCV). No clicking.

    from ballfind import find_balls, track_balls
    res = find_balls(bgr_image)          # full search
    res = track_balls(bgr_image, prev)   # cheap re-fit around the previous result, falls back to a full search

Result: {"L": {cx, cy, r, score, rms}, "R": {...}, "ok": bool}, with cx, cy, r as fractions of the image's LONG
SIDE (the convention index.html uses; works for landscape and portrait video; "L" is the left or the top ball), and score = fraction of the rim that fits the circle (0..1).

How it works
  1. Candidate circles from three independent cues: Hough circles, the sharp-texture blobs (chrome balls are
     full of detail while the background is defocused), and bright-edge contours.
  2. Each candidate is refined by a radial edge search + RANSAC circle fit, which also gives its rim-support score.
  3. The best left/right pair wins, judged by rim support and geometry (similar size, side by side, same height).
"""
import cv2
import numpy as np

WORK_W = 960


def _fit_circle(p):
    A = np.c_[2 * p[:, 0], 2 * p[:, 1], np.ones(len(p))]
    b = (p ** 2).sum(1)
    x = np.linalg.lstsq(A, b, rcond=None)[0]
    r2 = x[2] + x[0] ** 2 + x[1] ** 2
    return (x[0], x[1], np.sqrt(r2)) if r2 > 0 else None


def _ransac(p, r0, rng, iters=120):
    tol = 0.012 * r0
    best = None
    for _ in range(iters):
        c = _fit_circle(p[rng.choice(len(p), 3, replace=False)])
        if c is None or not 0.6 * r0 < c[2] < 1.4 * r0:
            continue
        inl = np.abs(np.hypot(p[:, 0] - c[0], p[:, 1] - c[1]) - c[2]) < tol
        if best is None or inl.sum() > best.sum():
            best = inl
    if best is None or best.sum() < 20:
        return None
    c = _fit_circle(p[best])
    for _ in range(3):
        if c is None:
            return None
        inl = np.abs(np.hypot(p[:, 0] - c[0], p[:, 1] - c[1]) - c[2]) < tol
        if inl.sum() < 20:
            break
        c = _fit_circle(p[inl]) or c
    d = np.hypot(p[inl][:, 0] - c[0], p[inl][:, 1] - c[1]) - c[2]
    return c, float(np.sqrt((d ** 2).mean())), int(inl.sum())


def _refine(g, circle, rng, band=0.14, n=360):
    """Radial edge search around a candidate; returns (cx, cy, r, score, rms) or None."""
    cx, cy, r = circle
    ang = np.linspace(0, 2 * np.pi, n, endpoint=False)
    rs = np.linspace(r * (1 - band), r * (1 + band), 110)
    X = (cx + np.cos(ang)[:, None] * rs[None]).astype(np.float32)
    Y = (cy + np.sin(ang)[:, None] * rs[None]).astype(np.float32)
    prof = cv2.remap(g, X, Y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=-1)
    inside = (X >= 0) & (X < g.shape[1] - 1) & (Y >= 0) & (Y < g.shape[0] - 1)
    grad = np.abs(prof[:, 4:] - prof[:, :-4])
    grad[~(inside[:, 4:] & inside[:, :-4])] = 0
    k = grad.argmax(1) + 2
    strength = grad.max(1)
    pts = np.c_[X[np.arange(n), k], Y[np.arange(n), k]]
    visible = strength > 0
    if visible.sum() < 40:
        return None
    thr = np.percentile(strength[visible], 40)
    keep = visible & (strength >= thr)
    if keep.sum() < 40:
        return None
    out = _ransac(pts[keep], r, rng)
    if out is None:
        return None
    (fx, fy, fr), rms, n_in = out
    # score: share of the strong rim samples that agree with the fitted circle (wrong circles score ~0.2)
    n_keep = int(keep.sum())
    return fx, fy, fr, min(1.0, n_in / n_keep), rms


def _candidates(g8):
    h, w = g8.shape
    w = max(h, w)                       # radii are fractions of the long side
    cands = []
    sm = cv2.GaussianBlur(g8, (0, 0), 1.5)
    for p2 in (45, 32, 24):
        c = cv2.HoughCircles(sm, cv2.HOUGH_GRADIENT, dp=1, minDist=0.12 * w, param1=110, param2=p2,
                             minRadius=int(0.09 * w), maxRadius=int(0.30 * w))
        if c is not None:
            cands += [tuple(x) for x in c[0][:8]]
    # sharp-texture blobs: balls carry fine detail, the background is defocused
    lap = np.abs(cv2.Laplacian(cv2.GaussianBlur(g8, (0, 0), 1.0), cv2.CV_32F))
    tex = cv2.GaussianBlur(lap, (0, 0), 6)
    for q in (55, 65, 75):
        m = (tex > np.percentile(tex, q)).astype(np.uint8) * 255
        m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8))
        m = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((9, 9), np.uint8))
        cnts, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for c in cnts:
            if cv2.contourArea(c) < np.pi * (0.09 * w) ** 2 * 0.5:
                continue
            (x, y), r = cv2.minEnclosingCircle(c)
            if 0.09 * w < r < 0.32 * w:
                cands.append((x, y, r))
            hull = cv2.convexHull(c)
            if len(hull) >= 5:
                (ex, ey), (a, b), _ = cv2.fitEllipse(hull)
                r2 = (a + b) / 4
                if 0.09 * w < r2 < 0.32 * w:
                    cands.append((ex, ey, r2))
    # edge-map circle votes (catches balls whose interior is smooth)
    edges = cv2.Canny(sm, 60, 140)
    c = cv2.HoughCircles(cv2.GaussianBlur(edges, (0, 0), 2), cv2.HOUGH_GRADIENT, dp=1.5, minDist=0.12 * w,
                         param1=100, param2=30, minRadius=int(0.09 * w), maxRadius=int(0.30 * w))
    if c is not None:
        cands += [tuple(x) for x in c[0][:6]]
    return cands


def _dedupe(cs, tol=0.12):
    out = []
    for c in sorted(cs, key=lambda t: -t[3]):
        if all(np.hypot(c[0] - o[0], c[1] - o[1]) > tol * c[2] or abs(c[2] - o[2]) > tol * c[2] for o in out):
            out.append(c)
    return out


def _order(a, b):
    """Left ball first (or top ball first when the pair is stacked, i.e. the phone is held upright)."""
    horizontal = abs(a[0] - b[0]) >= abs(a[1] - b[1])
    return (a, b) if (a[0] < b[0] if horizontal else a[1] < b[1]) else (b, a)


def _pair_ok(a, b, w=None):
    ra, rb = a[2], b[2]
    d = np.hypot(a[0] - b[0], a[1] - b[1])
    return abs(ra - rb) / max(ra, rb) < 0.25 and 1.55 * min(ra, rb) < d < 4.5 * max(ra, rb)


def _pack(c, w):
    return {"cx": float(c[0] / w), "cy": float(c[1] / w), "r": float(c[2] / w), "score": float(c[3]), "rms": float(c[4])}


def _prep(bgr):
    h, w = bgr.shape[:2]
    s = WORK_W / max(h, w)
    small = cv2.resize(bgr, (round(w * s), round(h * s)), interpolation=cv2.INTER_AREA)
    g = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
    return g


def find_balls(bgr, seed=0):
    g8 = _prep(bgr)
    w = max(g8.shape)
    rng = np.random.default_rng(seed)
    gf = cv2.GaussianBlur(g8, (0, 0), 1.2).astype(np.float32)
    refined = []
    raw = []
    for c in _candidates(g8):                      # cheap de-duplication before the expensive refine
        if all(np.hypot(c[0] - o[0], c[1] - o[1]) > 0.15 * c[2] or abs(c[2] - o[2]) > 0.15 * c[2] for o in raw):
            raw.append(c)
    for c in raw[:16]:
        r = _refine(gf, c, rng)
        if r is not None and 0.09 * w < r[2] < 0.30 * w:
            refined.append(r)
    refined = _dedupe(refined)
    best = None
    for i in range(len(refined)):
        for j in range(i + 1, len(refined)):
            a, b = refined[i], refined[j]
            if not _pair_ok(a, b, w):
                continue
            q = min(a[3], b[3]) + 0.3 * (a[3] + b[3]) - 3.0 * (a[4] + b[4]) / (a[2] + b[2])
            if best is None or q > best[0]:
                best = (q, a, b)
    if best is None or min(best[1][3], best[2][3]) < 0.28:
        return {"ok": False}
    _, a, b = best
    A, B = _order(a, b)
    return {"ok": True, "L": _pack(A, w), "R": _pack(B, w)}


def track_balls(bgr, prev, seed=0):
    """Re-fit around the previous circles. Falls back to a full search when the fit gets weak."""
    if not prev or not prev.get("ok"):
        return find_balls(bgr, seed)
    g8 = _prep(bgr)
    w = max(g8.shape)
    gf = cv2.GaussianBlur(g8, (0, 0), 1.2).astype(np.float32)
    rng = np.random.default_rng(seed)
    out = {"ok": True}
    for k in ("L", "R"):
        p = prev[k]
        r = _refine(gf, (p["cx"] * w, p["cy"] * w, p["r"] * w), rng, band=0.10)
        if r is None or r[3] < 0.25 or abs(r[2] / (p["r"] * w) - 1) > 0.08 \
                or np.hypot(r[0] - p["cx"] * w, r[1] - p["cy"] * w) > 0.12 * r[2]:
            return find_balls(bgr, seed)
        out[k] = _pack(r, w)
    if not _pair_ok((out["L"]["cx"], out["L"]["cy"], out["L"]["r"]), (out["R"]["cx"], out["R"]["cy"], out["R"]["r"])):
        return find_balls(bgr, seed)
    return out


class BallTracker:
    """Stateful wrapper: tracks cheaply, searches when lost, and rejects one-frame glitches."""

    def __init__(self):
        self.reset()

    def reset(self):
        self.prev = None
        self.hist = []
        self.rejects = 0
        self.lost = 0

    def update(self, bgr):
        r = track_balls(bgr, self.prev)
        if not r["ok"]:
            self.lost += 1
            return {"ok": False, "state": "searching" if self.prev is None or self.lost > 10 else "held",
                    **({k: self.prev[k] for k in ("L", "R")} if self.prev and self.lost <= 10 else {})}
        self.lost = 0
        if len(self.hist) >= 5 and self.rejects < 5:
            med = np.median([[h["L"]["r"], h["R"]["r"]] for h in self.hist[-8:]], axis=0)
            dev = max(abs(r["L"]["r"] / med[0] - 1), abs(r["R"]["r"] / med[1] - 1))
            if dev > 0.10:
                self.rejects += 1
                return {"ok": True, "state": "held", "L": self.prev["L"], "R": self.prev["R"]}
        self.rejects = 0
        self.prev = r
        self.hist.append(r)
        self.hist = self.hist[-12:]
        return {"ok": True, "state": "locked", "L": r["L"], "R": r["R"]}
