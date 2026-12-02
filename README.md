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

`receiver.py` runs an OpenCV ball finder (`ballfind.py`). The page sends a small JPEG about 5 times a second; the receiver finds both mirror balls, tracks them frame to frame, and returns the circles. The header pill shows `rims: locked 0.57/0.42` (rim-fit scores), `held` (a bad frame was ignored), or `searching…`.

- **Finding:** three independent cues (Hough circles, sharp-texture blobs, edge-circle votes) give candidate circles; each is refined by a radial edge search with RANSAC, and the best left/right pair wins. It needs no starting position.
- **Tracking:** after the first lock it only re-fits around the previous circles (about 25 ms), searches again if the fit weakens, and ignores one-frame glitches.
- **Focal length:** once locked, it is solved automatically from the *Camera→ball cm* value (default 19.5 cm). Change that number if your camera sits at a different distance, then press **Re-detect balls**.
- **Override:** dragging a circle pauses auto-tracking for 8 seconds. Turn *Auto ball tracking* off for fully manual use. If the receiver is not running, the page falls back to its weaker in-browser rim fit.

Checked on your recordings: 62/62 frames of the new video, 95/98 of the old two-ball video and all four current stills locked on the right balls. From a deliberately wrong starting calibration the page locked within 2 seconds and solved a 29.5 mm-equivalent focal length (19–21 cm ball distances, 9.2 cm spacing). Old single-ball photos (`IMG_3611`–`3617`) are not supported: it expects two balls side by side.

## Setup on the page

1. Press the camera button. Wait for `rims: locked`.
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

## What was and was not tested

Tested here (Chromium, `test_clip.mp4`): page loads, rims auto-fit, unwrap, pose / hands / face models, triangulation (hand points about 1 cm ray gap), WebSocket to the bridge, and all seven OSC messages arriving over UDP with the right argument counts.

**Not tested:** a real phone (camera permission, the https certificate, performance), Safari, or the TrackOSC Processing sketches. Body tracking in the test clip is sparse because the person there holds the headset in their hands instead of wearing it. Expect to retune pitch/fov for the real wearing position, and expect Face to work poorly while the headset hides the face.

## Files

`index.html`, `receiver.py`, `ballfind.py` (OpenCV ball finder), `requirements.txt`, `test_clip.mp4` (test video), `calib_check.py` / `stereo_check.py` / `board_check.py` / `CALIBRATION_PLAN.md` (the calibration checks from earlier), `calibration_provisional.json`.
