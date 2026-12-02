# Mirror-ball calibration: how we decide if it is good

Input: `IMG_3657.mov` (4K, 60 fps, the rig is held still relative to the phone while the scene moves).
Tooling: `calib_check.py` (this folder). Everything below is measured, not eyeballed.

## What the calibration has to give us
For each ball: centre `C` (3D, camera frame, cm) and radius `R`, plus the camera focal length `f` (px).
Everything downstream (unwrap, rays, triangulation) is only as good as these.

## Tests, in order. Each has a pass bar and a "what to fix" if it fails.

### A. Capture quality (is the video usable at all?)
| # | Test | How | Pass |
|---|------|-----|------|
| A1 | Ball size in frame | fitted rim diameter / frame width | 25-40 %, rim not clipped by frame edge |
| A2 | Rim sharpness | gradient energy on the rim band vs. a background band | rim in focus (ratio > 1) |
| A3 | Clipping | % of ball pixels at 255 (specular / window glare) | < 2 % |
| A4 | Exposure stability | mean ball brightness over time | drift < 15 % (auto-exposure locked) |

### B. Rig rigidity (does the camera-to-ball geometry stay fixed?)
The calibration is a constant. If the rig flexes, nothing can be calibrated.
| # | Test | How | Pass |
|---|------|-----|------|
| B1 | Centre jitter | std of fitted rim centre over all frames, px | < 0.2 % of ball diameter (about 3 px) |
| B2 | Radius jitter | std of fitted rim radius | < 0.3 % |
| B3 | Drift | linear trend of centre/radius over the clip | no trend |

### C. Ball quality (is it a sphere, are the two the same?)
| # | Test | How | Pass |
|---|------|-----|------|
| C1 | Roundness | fit an ellipse to the rim, axis ratio and rim-fit residual | ratio close to the value a perfect sphere gives at that image position (see C-note) |
| C2 | Match | left vs right radius (px) | within 1 % (same ball, same depth) |
| C3 | Alignment | left vs right centre y; sphere centres are collinear with the crossbar | within ~1 % of diameter |
| C4 | Rim fit | RMS distance of rim points to the fitted circle | < 0.5 % of radius |

C-note: a sphere off the optical axis projects to a slightly elongated ellipse; the expected
ratio depends on `f`. So C1 is also a consistency check on `f`: the right `f` makes both balls
come out as perfect spheres at the same distance.

### D. Intrinsics (is `f` right?)
Video focal length is NOT the photo EXIF value (video crops for stabilisation / 16:9).
We solve `f` by requiring the two ball distances to agree (same depth rig) and the
reflected straight lines to be straight (E1). Report the fitted `f` and hFOV.

### E. Geometry tests on the reflections (the ones that actually matter)
| # | Test | How | Pass |
|---|------|-----|------|
| E1 | Line straightness | unwrap to a perspective view, detect the checkerboard grid, measure how far lines bow | < 1 % of the line length |
| E2 | Far-field agreement | rays to far objects must be parallel from both balls; match features between the two unwrapped views | disparity of far points < 1.5 deg |
| E3 | Perpendicular boards | triangulate corners of the two boards (wall + table), fit planes | angle 90 deg +/- 3 deg, plane RMS < 2 mm |
| E4 | Scale | board square size is known; triangulated square size vs. real | < 5 % |

E3 and E4 need the checkerboard square size (cm). That is the one number I will ask for.

## Verdict rule
Hardware pass = A + B + C. Calibration pass = D + E.
If hardware fails, no software fix can rescue it; the fix goes in the setup notes.
