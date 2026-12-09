# MeCap mirror-ball tracker (phone page + laptop receiver)

Two things:

| File | Runs on | What it does |
|---|---|---|
| `index.html` | phone (or laptop) | Captures video, unwraps both mirror balls on the GPU, runs MediaPipe body / hands / face on each unwrapped view, triangulates every landmark from the two balls, sends **standard OSC**. |
| `receiver.py` | laptop | Serves `index.html`, takes the page's WebSocket, and forwards each OSC packet **unchanged** as a UDP datagram to your OSC app (default `127.0.0.1:9527`). Browsers cannot send UDP, so this bridge is required. |

## Run it

```powershell
pip install -r requirements.txt
python receiver.py
```

- **Laptop:** open `http://localhost:8080`. Press *Video file…* (or *Front / webcam*).
- **Phone:** open the `https://<laptop-ip>:8443` address that `receiver.py` prints, accept the certificate warning once, press *Rear camera*. Phone and laptop must be on the same Wi-Fi; allow Python through the Windows firewall when asked. Phones only allow the camera over https, which is why the self-signed certificate exists.
- **No headset handy:** `http://localhost:8080/?video=test_clip.mp4` loops a clip from your calibration video.
- Page and models need internet (MediaPipe loads from jsDelivr / Google storage the first time).

## Automatic ball calibration (no clicking)

The balls are found and tracked automatically, with **OpenCV**, on either side:

- **In the page** (default when no receiver is connected, so it also works from GitHub Pages): OpenCV.js (about 9 MB, loaded once from docs.opencv.org) runs in a background Web Worker, so video and tracking stay smooth.
- **On the receiver** (`ballfind.py`, used automatically when `receiver.py` is connected): the same algorithm in Python/OpenCV. Pick with *Ball finder* = auto / browser / receiver.

How it works: Hough circles and sharp-texture blobs propose candidates; each is refined by a radial edge search with RANSAC; the best left/right pair wins. After the first lock it only re-fits around the previous circles (about 20 ms) and searches again, at most once a second, if the fit weakens. One-frame glitches are ignored. The header pill shows `rims: locked 0.57/0.42 · browser` (rim-fit scores), `held`, or `searching…`.

- **Portrait or landscape:** both work. Circles are stored as fractions of the long side. In portrait the "left" ball is the top one.
- **Focal length:** once locked it is solved from the *Camera→ball cm* value (default 18 cm: lens to ball centre, as measured on the current rig). Change it if your camera sits elsewhere, then press **Re-detect balls**. The focal length keeps being re-solved (smoothed) while the balls are locked, so one bad first lock can't leave it wrong.
- **Portrait phone:** when the balls are stacked vertically the unwrap treats image-*right* as the wearer's up (left/top ball = wearer's left). If your views come out sideways or upside-down, set **Head direction in image** to the other value. Output OSC axes follow the same setting.
- **Override:** dragging a circle pauses auto-tracking for 8 seconds. Turn *Auto ball tracking* off for fully manual use.

Checked on your recordings: the browser version and the Python version both lock on all frames of the new video (landscape and rotated to portrait) and agree with each other and with the earlier independent fit; starting from a deliberately wrong calibration the page locks within about 2 seconds and solves a 29 mm-equivalent focal length (18–20 cm ball distances, 9.2 cm spacing). Not supported: single-ball photos; it needs two balls.

## Current rig (12-04)

Two 80 mm chrome balls, **14 cm apart (centre to centre)**, mounted **18 cm in front of the lens**, level with the lens and symmetric about the camera's optical axis. The page's default **Camera→ball cm** is 18 (lens to ball centre; your recording of the finished rig fits 17.5–18 cm). Why this layout, from a simple geometric model (not yet checked against real footage):

- Ball size in the image depends mostly on distance from the lens, so the balls cannot be both far apart and large. 14 cm / 18 cm keeps about 295 px ball radius at 1080p (about 590 px at 4K) while a wider baseline than the old 9.6 cm cuts the modelled 3D error from about 15.6 cm to about 10 cm.
- Balls tilting toward each other does nothing (a sphere looks the same from every angle). What matters is that the lens sits exactly between the two ball centres and the rod is perpendicular to the viewing direction. After building, the page's status line shows each ball's distance from the lens; adjust until the two match within about 3%.
- Record at **3840x2160** (Capture size) to double the ball pixels. The status line's `f=` is about 1390 px at 1080p and about 2780 px at real 4K, so it shows whether the phone delivered 4K.
- Keep the rod rigid: any flex moves the circles and breaks the calibration.

## Level shared view (12-05, default)

Both balls now render the **same** camera: looking straight back at the wearer, level, with the same axes, so vertical lines stay vertical and the two views form a rectified pair (before 12-05 each ball got its own tilted view, so walls and body leaned differently in the left and right views and the two balls' rays missed each other by 5-19 degrees on the ultimate test recording; with the shared view that dropped to about 1-5 degrees for shoulders, elbows and hips). To keep you in frame without tilting, each view's image window is slid toward where the body is: set **body right of lens / below lens / behind lens (cm)** under *Unwrapped view* (defaults 10 / 25 / 12 measured on the test recording; the camera sat about 10 cm to the wearer's right of the body midline). **Hide the other ball in each view** (on) grays out the other ball's reflection, which otherwise shows a small clean copy of the person that the pose model picks instead of you (right-view shoulder detections went from 7% to 97%). Turn **Level shared view** off to get the old per-ball yaw/pitch/FOV views back.

## Headset mask

The phone and cardboard sit in a fixed spot in each ball's view and tend to pull the body model onto them. **Mask headset** (off by default since 12-03: on your recording it cut pose detection from about 97% to 60–87% per view, because it also hides the face the model uses to find you; the default view is now 130° at −30° pitch, which on raw footage raised both-view pose detection to 94% and tripled the share of joints whose two rays agree to within 3 cm) paints that spot gray before the models see it. The ellipses were measured on your rig (left ball centred at longitude −2.5°, right at −24°, about 38° × 24° each); *Mask size* and the two *Mask shift* sliders adjust them, and the gray patch is visible in the unwrapped views so you can line it up. If you rebuild the rig, re-align it or turn it off. On your footage it roughly doubled the number of joints whose two views agree in an offline test, but in a short in-page test it made no clear difference, so judge it on your own recordings.

## Tracking the balls through fast motion

The ball tracker now follows balls that move quickly in the frame, starts re-searching immediately when it loses them, drops stale circles after about half a second, and never draws saved circles before the first lock. In a simulated shaking test (footage panned and moved at up to about 1000 px/s) it stayed locked 92–97% of the time, against 9–76% for the previous version. While not locked, circles are dashed amber (or hidden before the first lock, with a "Looking for the two balls…" message).

## Full-screen calibration and camera start

- **⛶ Full-screen calibration** (header or controls) shows only the camera with the detected circles (green once locked), a status line, and the two real unwrapped views in the bottom-right corner. Leave with the big **✕**, a double-tap anywhere, or Esc. You can still drag a circle there. iPhone Safari cannot hide its address bar for web pages, so this covers the page instead; "Add to Home Screen" gives a true full screen.
- The page asks for the **rear camera** as soon as it opens. If the browser blocks that (or you declined), a **Tap to start the rear camera** button appears.

## GitHub Pages / static hosting

A static host cannot run the OSC bridge. The page still tracks and calibrates there, but to send OSC set **Bridge URL** to `wss://<laptop-ip>:8443/ws`, after opening `https://<laptop-ip>:8443` once on the phone and accepting its certificate.

## Setup on the page

1. Open the page and allow the rear camera. Wait for `rims: locked` (use full-screen calibration to check it).
2. Aim the unwrapped view with *Pitch / Yaw / Field of view* until the **body** is centred and upright in both views (below the camera, so a negative pitch). Wide fields of view (over about 110°) stretch the picture and models fail; 80–100° works best.
3. Tick **Body / Hands / Face**. Each model runs twice per frame (once per ball), so on a phone start with Body only and lower the target fps if latency grows. All settings are remembered on that device.

Knobs: auto ball tracking (on/off, rate), auto focal length, target fps (1–60), capture size, body/hands/face, body model (lite/full/heavy), detection and joint confidence, max ray gap and max distance (filters bad 3D points), view size and angle, ball diameter, focal length, OSC host/port, which view feeds the 2D messages.

## OSC output (TrackOSC-compatible)

Every message starts with `int32 width, int32 height, int32 n`, then `n` detections. Frame size = the unwrapped view size in pixels (origin top-left, never mirrored).

| Address | Per detection |
|---|---|
| `/camerainfo` | `w h 0 0` (no `n`) |
| `/poses/arr` | `conf`, 17 × (`x y conf`) in PoseNet order; pixels in the chosen unwrapped view |
| `/poses3d/arr` | `conf` (fraction of joints triangulated), `height` (m), 17 × (`x y z px py`), TrackOSC 3D joint order (root, spine, centerShoulder, centerHead, topHead, then L/R arms and legs). `root`, `spine`, `centerHead`, `topHead` are derived from MediaPipe points. A joint that could not be triangulated is all zeros. Sent with `n=0` when fewer than 4 joints are available. |
| `/hands/arr` | `conf`, 21 × (`x y conf`), 2D |
| `/hands3d/arr` (extra) | `conf`, 21 × (`x y z conf`); `conf=0` and zeros for a missing point |
| `/faces/arr` | `conf`, 76 × (`x y conf`), 2D. These are 76 MediaPipe face-mesh points (lips, eyes, nose, chin), **not** Apple Vision's constellation order |
| `/faces3d/arr` (extra) | `conf`, 76 × (`x y z conf`) |

3D units are **metres**, camera at the origin: **x right** (the wearer's right), **y up**, **z toward the wearer** (right-handed; the body is at positive z, below the lens so negative y). Flip a sign in your receiver if you want a different convention.

TrackOSC already ships receivers for these addresses: `TrackOSC/Examples/Processing/TrackOSCReceiver3D` (oscP5, port 9527) should draw `/poses3d/arr` directly. I have **not** run it against this page. The `/hands3d` and `/faces3d` messages are additions it will ignore.

## Gallery and dance floor (12-09)

Everyone who is tracking appears on **`http://<hub>:8080/dance.html`**, all at once, each as their own saved avatar on their own spot of a neon floor, with a name tag. Drag to orbit, scroll to zoom out and see everyone, click an avatar to zoom in (yours opens the editor).

- **Your name tag:** the full-screen calibration page has a *Your name tag* field (also in the Pixelizer and on the dance floor). Your tracker then sends a `dance` message about 20 times a second.
- **Points, not video:** that message is 33 body points in millimetres plus the two ball centres, about 300 bytes. Nothing from the camera leaves the phone for this. Missing points are `x = -32768`.
- **One receiver = one live person.** To put several people on one floor, run one receiver normally (the hub) and start the others with `python receiver.py --hub http://<hub-ip>:8080`. They forward their dancer's points and pass avatar saves to the hub, so every page only talks to its own receiver. Several phones can also point at the same receiver.
- **Avatars:** draw one in the Pixelizer or the dance floor editor and *save to gallery*. It is stored as one small file, `gallery/rigs/<id>.json` (`format: "mecap-rig"`: the 14 joints and the drawing as a PNG), and can be downloaded or loaded as a `.mecap-rig.json`. Only the browser that saved it (secret key in `localStorage`, `mecap.me`) can change or delete it; *wear this avatar* lets your tracker use someone else's. Anyone without a saved drawing gets the sample figure in their own colour.
- **Takes:** the *rec* button on the floor writes every dancer's points to `gallery/takes/<time>.jsonl` (one frame per line) on the hub. There is no replay page yet.
- The hub drops a dancer after 20 s without a frame. Everything lives in `gallery/` (git-ignored); the hub trusts everyone on the network, so use it on a network you trust.

## What was and was not tested

Tested here (Chromium, `test_clip.mp4`): page loads, rims auto-fit, unwrap, pose / hands / face models, triangulation (hand points about 1 cm ray gap), WebSocket to the bridge, and all seven OSC messages arriving over UDP with the right argument counts.

**Not tested:** a real phone (camera permission, the https certificate, performance), Safari, or the TrackOSC Processing sketches. Body tracking in the test clip is sparse because the person there holds the headset in their hands instead of wearing it. Expect to retune pitch/fov for the real wearing position, and expect Face to work poorly while the headset hides the face.

## Files

`index.html`, `receiver.py`, `gallery.py` (dance floor hub), `dance.html` + `dance.js` (dance floor), `pixelizer.html` + `puppet.js` (drawing to puppet), `me.js` (your name / key), `ballfind.py` (OpenCV ball finder), `requirements.txt`, `test_clip.mp4` (test video), `calib_check.py` / `stereo_check.py` / `board_check.py` / `CALIBRATION_PLAN.md` (the calibration checks from earlier), `calibration_provisional.json`.
