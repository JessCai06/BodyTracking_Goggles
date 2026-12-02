"""Unwrap the reflection in a mirror sphere (the first step of MeCap).

    python unwrap.py photo.jpg                 # one sphere
    python unwrap.py photo.jpg --spheres 2     # two spheres, one after the other
    python unwrap.py photo.jpg --reuse         # skip clicking, use saved points

Camera coordinates: x right, y down, z forward, origin at the lens.
"""

import argparse
import json
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageOps


def load_photo(path):
    """Return (BGR image, 35 mm equivalent focal length from EXIF or None)."""
    im = Image.open(path)
    f35 = im.getexif().get_ifd(0x8769).get(41989)  # FocalLengthIn35mmFilm
    im = ImageOps.exif_transpose(im).convert("RGB")
    return cv2.cvtColor(np.array(im), cv2.COLOR_RGB2BGR), float(f35) if f35 else None


def intrinsics(width, height, f35):
    """Pinhole model. A 35 mm equivalent focal length is defined on the diagonal."""
    f = f35 * np.hypot(width, height) / np.hypot(36.0, 24.0)
    return f, (width - 1) / 2.0, (height - 1) / 2.0


def normalize(v):
    return v / np.linalg.norm(v, axis=-1, keepdims=True)


def pixel_rays(points, cam):
    f, cx, cy = cam
    p = np.asarray(points, float)
    return normalize(np.stack([(p[..., 0] - cx) / f, (p[..., 1] - cy) / f,
                               np.ones(p.shape[:-1])], axis=-1))


def fit_sphere(rim_points, cam, radius=1.0):
    """Rays to the rim are tangent to the sphere, so they lie on a cone:
    ray . axis = cos(alpha). Solve ray . m = 1, where m = axis / cos(alpha).

    Returns the sphere centre, in the same units as radius.
    """
    rays = pixel_rays(rim_points, cam)
    m = np.linalg.lstsq(rays, np.ones(len(rays)), rcond=None)[0]
    cos_a = 1.0 / np.linalg.norm(m)
    if not 0.0 < cos_a < 1.0:
        raise ValueError("Those points do not describe a sphere. Click around its outer edge.")
    return m * cos_a * radius / np.sqrt(1.0 - cos_a ** 2)


def sphere_frame(centre):
    """Axes seen from the sphere: right, up, and forward (back toward the camera)."""
    forward = -normalize(centre)
    up = np.array([0.0, -1.0, 0.0])
    up = normalize(up - forward * (up @ forward))
    return np.cross(forward, up), up, forward


def sample_directions(image, cam, centre, radius, directions, iterations=12):
    """For each outgoing direction v, find the mirror point P that reflects the
    camera ray into v, and return the colour the camera sees at P.

    Mirror law: the normal n is parallel to (v - d), where d is the camera ray
    to P. d depends on P, so iterate, starting from the ray to the centre.
    """
    f, cx, cy = cam
    d = np.broadcast_to(normalize(centre), directions.shape)
    for _ in range(iterations):
        n = normalize(directions - d)
        point = centre + radius * n
        d = normalize(point)
    map_x = (f * point[..., 0] / point[..., 2] + cx).astype(np.float32)
    map_y = (f * point[..., 1] / point[..., 2] + cy).astype(np.float32)
    out = cv2.remap(image, map_x, map_y, cv2.INTER_LINEAR)
    # Directions hidden behind the sphere itself cannot be seen: leave them black.
    blind = directions @ normalize(centre) > np.cos(np.radians(8))
    out[blind] = 0
    return out


def equirectangular(image, cam, centre, radius=1.0, width=1440):
    """360 x 180 degree panorama. The middle of the image looks back at the camera."""
    height = width // 2
    lon = ((np.arange(width) + 0.5) / width - 0.5) * 2 * np.pi
    lat = (0.5 - (np.arange(height) + 0.5) / height) * np.pi
    lon, lat = np.meshgrid(lon, lat)
    right, up, forward = sphere_frame(centre)
    v = ((np.cos(lat) * np.sin(lon))[..., None] * right
         + np.sin(lat)[..., None] * up
         + (np.cos(lat) * np.cos(lon))[..., None] * forward)
    return sample_directions(image, cam, centre, radius, v)


def perspective(image, cam, centre, radius=1.0, yaw=0.0, pitch=0.0, fov=90.0, size=600):
    """Virtual pinhole camera at the sphere. yaw: + is right. pitch: + is up."""
    right, up, forward = sphere_frame(centre)
    y, p = np.radians(yaw), np.radians(pitch)
    look = np.cos(p) * (np.cos(y) * forward + np.sin(y) * right) + np.sin(p) * up
    v_right = np.cos(y) * right - np.sin(y) * forward
    v_up = np.cross(v_right, look)
    half = np.tan(np.radians(fov) / 2)
    s = ((np.arange(size) + 0.5) / size * 2 - 1) * half
    u, w = np.meshgrid(s, -s)
    v = normalize(look + u[..., None] * v_right + w[..., None] * v_up)
    return sample_directions(image, cam, centre, radius, v)


def click_rim(image, cam, label):
    """Collect points on the sphere's edge, with a magnifier for precision."""
    scale = min(1.0, 1200 / image.shape[1], 800 / image.shape[0])
    small = cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    points, mouse = [], [0, 0]

    def on_mouse(event, x, y, flags, _):
        mouse[:] = [x, y]
        if event == cv2.EVENT_LBUTTONDOWN:
            points.append([x / scale, y / scale])

    name = f"{label}: click 8+ points on the edge | Z undo | Enter done | Esc quit"
    cv2.namedWindow(name)
    cv2.setMouseCallback(name, on_mouse)
    while True:
        view = small.copy()
        for x, y in points:
            cv2.circle(view, (int(x * scale), int(y * scale)), 3, (0, 255, 0), -1)
        if len(points) >= 5:
            try:
                centre = fit_sphere(points, cam)
                # Draw the fitted outline: project the tangent cone back to the image.
                a = normalize(centre)
                e1 = normalize(np.cross(a, [0.0, 1.0, 0.0]))
                e2 = np.cross(a, e1)
                alpha = np.arcsin(1.0 / np.linalg.norm(centre))
                t = np.linspace(0, 2 * np.pi, 200)[:, None]
                rays = np.cos(alpha) * a + np.sin(alpha) * (np.cos(t) * e1 + np.sin(t) * e2)
                f, cx, cy = cam
                outline = (rays[:, :2] / rays[:, 2:] * f + [cx, cy]) * scale
                cv2.polylines(view, [outline.astype(np.int32)], True, (0, 255, 255), 1)
            except ValueError:
                pass
        # Magnifier in the top-left corner (moves right when the cursor is there).
        px, py = mouse[0] / scale, mouse[1] / scale
        patch = cv2.getRectSubPix(image, (60, 60), (float(px), float(py)))
        zoom = cv2.resize(patch, (240, 240), interpolation=cv2.INTER_NEAREST)
        cv2.drawMarker(zoom, (120, 120), (0, 255, 0), cv2.MARKER_CROSS, 20, 1)
        x0 = view.shape[1] - 240 if mouse[0] < 260 and mouse[1] < 260 else 0
        if view.shape[0] >= 240 and view.shape[1] >= 240:
            view[0:240, x0:x0 + 240] = zoom
        cv2.imshow(name, view)
        key = cv2.waitKey(20) & 0xFF
        if key == 27 or cv2.getWindowProperty(name, cv2.WND_PROP_VISIBLE) < 1:
            raise SystemExit("Cancelled.")
        if key == ord("z") and points:
            points.pop()
        if key == 13 and len(points) >= 5:
            cv2.destroyWindow(name)
            return points


def explore(image, cam, centre, radius, label):
    """Look around from the sphere with the keyboard."""
    yaw, pitch, fov = 0.0, 0.0, 90.0
    name = f"{label} view: WASD look | -/= zoom | Enter next"
    while True:
        cv2.imshow(name, perspective(image, cam, centre, radius, yaw, pitch, fov))
        key = cv2.waitKey(0) & 0xFF
        if key in (13, 27, 255) or cv2.getWindowProperty(name, cv2.WND_PROP_VISIBLE) < 1:
            break
        yaw += {ord("a"): -10, ord("d"): 10}.get(key, 0)
        pitch = float(np.clip(pitch + {ord("w"): 10, ord("s"): -10}.get(key, 0), -90, 90))
        fov = float(np.clip(fov + {ord("-"): 10, ord("="): -10}.get(key, 0), 30, 140))
    cv2.destroyAllWindows()
    return perspective(image, cam, centre, radius, yaw, pitch, fov)


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("photo", type=Path)
    ap.add_argument("--spheres", type=int, default=1)
    ap.add_argument("--f35", type=float, help="35 mm equivalent focal length (overrides EXIF)")
    ap.add_argument("--diameter-cm", type=float, help="sphere diameter, to report its distance")
    ap.add_argument("--reuse", action="store_true", help="use previously clicked points")
    args = ap.parse_args()

    image, exif_f35 = load_photo(args.photo)
    f35 = args.f35 or exif_f35
    if not f35:
        f35 = 26.0
        print("No focal length in the photo; assuming 26 mm. Set --f35 if you know it.")
    height, width = image.shape[:2]
    cam = intrinsics(width, height, f35)
    print(f"Photo {width}x{height}, focal length {f35:g} mm equivalent ({cam[0]:.0f} px)")

    out_dir = Path(__file__).parent / "output"
    out_dir.mkdir(exist_ok=True)
    saved = out_dir / f"{args.photo.stem}_points.json"
    if args.reuse:
        rims = json.loads(saved.read_text())
    else:
        rims = [click_rim(image, cam, f"Sphere {i + 1}") for i in range(args.spheres)]
        saved.write_text(json.dumps(rims))

    # Reflected directions do not depend on the sphere's real size or distance,
    # so a radius of 1 is fine unless a distance is wanted.
    radius = args.diameter_cm / 2 if args.diameter_cm else 1.0
    for i, rim in enumerate(rims, 1):
        centre = fit_sphere(rim, cam, radius)
        if args.diameter_cm:
            print(f"Sphere {i}: centre {np.round(centre, 1)} cm, "
                  f"{np.linalg.norm(centre):.1f} cm from the lens")
        stem = out_dir / f"{args.photo.stem}_sphere{i}"
        pano_path = f"{stem}_panorama.png"
        pano = equirectangular(image, cam, centre, radius)
        cv2.imencode(".png", pano)[1].tofile(pano_path)
        cv2.imshow(f"Sphere {i} panorama", pano)
        view = explore(image, cam, centre, radius, f"Sphere {i}")
        cv2.imencode(".png", view)[1].tofile(f"{stem}_view.png")
        print(f"Saved {pano_path} and {stem}_view.png")


if __name__ == "__main__":
    main()
