// Round-trip geometry test. Run inside index.html (after the balls are locked):  eval(await (await fetch('/geotest.js')).text())
// Independent forward model: a known 3D point X -> the point P on each ball where the camera sees X reflected -> camera pixel.
// Then the page's OWN code goes backwards: WebGL unwrap of a synthetic image with a dot at that pixel -> crop pixel -> rayDir -> mirrorPoint -> triangulate.
// If the page is self-consistent, X comes back (to within a few mm of pixel rounding).
window.__geo = (() => {
  const M = window.__mecap, G = M.geo, S = M.S;
  const sub=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]], add=(a,b)=>[a[0]+b[0],a[1]+b[1],a[2]+b[2]], mul=(a,s)=>[a[0]*s,a[1]*s,a[2]*s];
  const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2], len=a=>Math.hypot(...a), nrm=a=>mul(a,1/len(a));
  const R = S.ballMm / 20, f = G.focalPx(), VW = G.VW, VH = G.VH;
  G.updateRig(); const U = G.RIGU, Rt = [-U[1], U[0], 0], FW = [0, 0, 1];
  const CL = M.fitSphere(M.circPx(M.CAL.L)), CR = M.fitSphere(M.circPx(M.CAL.R)), Cs = [CL, CR];
  const W = (r, u, fw) => add(add(mul(Rt, r), mul(U, u)), mul(FW, fw));          // wearer frame (cm: right, up, forward; camera = origin) -> camera frame

  // --- independent reflection solve (no page code): P on the sphere where the camera ray reflects toward X
  function reflect(C, X){
    const toO = nrm(mul(C, -1)), xc = sub(X, C); let e2 = sub(xc, mul(toO, dot(xc, toO))); if (len(e2) < 1e-9) e2 = [1,0,0]; e2 = nrm(e2);
    const at = th => { const n = add(mul(toO, Math.cos(th)), mul(e2, Math.sin(th))), t = add(mul(toO, -Math.sin(th)), mul(e2, Math.cos(th))), P = add(C, mul(n, R));
      const a = nrm(mul(P, -1)), b = nrm(sub(X, P)), ang = v => Math.atan2(dot(v, t), dot(v, n)); return {P, n, a, b, g: ang(a) + ang(b)}; };
    let hi = 0; for (let th = 0; th < Math.PI; th += 0.001){ if (dot(at(th).n, at(th).a) <= 0) break; hi = th; }   // visible part of the ball
    let lo = 0; if (at(lo).g < 0 || at(hi).g > 0) return null;
    for (let i = 0; i < 60; i++){ const m = (lo + hi) / 2; if (at(m).g > 0) lo = m; else hi = m; }
    const r = at((lo + hi) / 2); if (dot(r.n, r.b) <= 0) return null;                    // X is behind the ball
    return {P: r.P, v: r.b, px: [f * r.P[0] / r.P[2] + VW / 2, f * r.P[1] / r.P[2] + VH / 2]};
  }
  const tri = (r1, r2) => M.triangulate(r1, r2);

  // --- test points (wearer frame, cm; camera at the eyes)
  const body = {
    'shoulder L': [-21,-22,-12], 'shoulder R': [21,-22,-12], 'elbow L (down)': [-23,-47,-12], 'elbow R (down)': [23,-47,-12],
    'wrist L (down)': [-24,-72,-10], 'wrist R (down)': [24,-72,-10], 'hip L': [-15,-68,-12], 'hip R': [15,-68,-12],
    'elbow L (T)': [-46,-22,-12], 'wrist R (T)': [73,-22,-12], 'elbow L (up)': [-22,3,-12], 'wrist R (up)': [22,28,-10],
    'elbow R (fwd)': [21,-22,13], 'wrist L (fwd)': [-21,-22,40]};

  // A. pure math: page mirrorPoint vs independent solve; triangulating the exact rays
  const A = {};
  for (const [k, w] of Object.entries(body)){
    const X = W(...w), r = Cs.map(C => reflect(C, X));
    if (!r[0] || !r[1]) { A[k] = 'not visible in both balls'; continue; }
    const mp = r.map((q, i) => G.mirrorPoint(Cs[i], R, q.v)), mpErr = Math.max(...mp.map((p, i) => len(sub(p, r[i].P)))) * 10;
    const t = tri({o: mp[0], v: r[0].v}, {o: mp[1], v: r[1].v});
    A[k] = {mirrorPointErr_mm: +mpErr.toFixed(2), triErr_mm: t ? +(len(sub(t.p, X)) * 10).toFixed(2) : 'fail', camPxL: r[0].px.map(Math.round), camPxR: r[1].px.map(Math.round)};
  }

  // B. full pipeline with the real WebGL unwrap: one dot at a time in a black synthetic camera image
  const B = {}, keep = {maskOn: S.maskOn, maskOther: S.maskOther}; S.maskOn = false; S.maskOther = false;
  const sx = G.srcC.getContext('2d'), s = S.viewSize, half = Math.tan(G.viewFov() * Math.PI / 360);
  const blob = cv => { const d = cv.getContext('2d').getImageData(0, 0, s, s).data; let sw = 0, x = 0, y = 0, mx = 0;
    for (let j = 0; j < s; j++) for (let i = 0; i < s; i++){ const v = d[(j*s+i)*4]; mx = Math.max(mx, v); if (v > 40){ sw += v; x += v*(i+.5); y += v*(j+.5); } }
    return sw ? {nx: x/sw/s, ny: y/sw/s, peak: mx} : null; };
  for (const [k, w] of Object.entries(body)){
    const X = W(...w), r = Cs.map(C => reflect(C, X)); if (!r[0] || !r[1]) { B[k] = 'not visible in both balls'; continue; }
    sx.fillStyle = '#000'; sx.fillRect(0, 0, VW, VH); sx.fillStyle = '#fff';
    for (const q of r){ sx.beginPath(); sx.arc(q.px[0], q.px[1], 2.5, 0, 7); sx.fill(); }
    const bases = G.renderViews(CL, CR), bl = [blob(G.vL), blob(G.vR)];
    if (!bl[0] || !bl[1]) { B[k] = 'outside the crop in ' + (!bl[0] ? 'L' : '') + (!bl[1] ? 'R' : ''); continue; }
    const rays = bl.map((b, i) => { const v = G.rayDir(bases[i], half, b.nx, b.ny); return {o: G.mirrorPoint(Cs[i], R, v), v}; });
    const angErr = rays.map((ry, i) => Math.acos(Math.min(1, dot(ry.v, r[i].v))) * 180 / Math.PI), t = tri(rays[0], rays[1]);
    B[k] = {rayErr_deg: angErr.map(a => +a.toFixed(2)), err3d_cm: t ? +len(sub(t.p, X)).toFixed(1) : 'fail', crop: bl.map(b => [+b.nx.toFixed(3), +b.ny.toFixed(3)]),
            got: t ? (() => { const d = sub(t.p, X); return 'off by right ' + dot(d, Rt).toFixed(1) + ', up ' + dot(d, U).toFixed(1) + ', fwd ' + dot(d, FW).toFixed(1) + ' cm'; })() : ''};
  }
  Object.assign(S, keep);

  // C. ball circle -> sphere: exact silhouette of a ball at CL/CR -> least-squares circle -> fitSphere -> how far from the truth
  const Cfit = {};
  Cs.forEach((C, i) => {
    const c = nrm(C), al = Math.asin(R / len(C)); let e1 = nrm([c[1], -c[0], 0]); if (!isFinite(e1[0])) e1 = [1,0,0]; const e2 = [c[1]*e1[2]-c[2]*e1[1], c[2]*e1[0]-c[0]*e1[2], c[0]*e1[1]-c[1]*e1[0]];
    const pts = []; for (let k = 0; k < 180; k++){ const ph = k / 180 * 2 * Math.PI, d = add(mul(c, Math.cos(al)), mul(add(mul(e1, Math.cos(ph)), mul(e2, Math.sin(ph))), Math.sin(al))); pts.push([f*d[0]/d[2] + VW/2, f*d[1]/d[2] + VH/2]); }
    let Sx=0,Sy=0,Sxx=0,Syy=0,Sxy=0,Sxz=0,Syz=0,Sz=0; const n = pts.length;                   // Kasa least-squares circle
    for (const [x, y] of pts){ const z = x*x + y*y; Sx+=x; Sy+=y; Sxx+=x*x; Syy+=y*y; Sxy+=x*y; Sxz+=x*z; Syz+=y*z; Sz+=z; }
    const Am = [[Sxx,Sxy,Sx],[Sxy,Syy,Sy],[Sx,Sy,n]], bv = [Sxz,Syz,Sz];
    const det3 = m => m[0][0]*(m[1][1]*m[2][2]-m[1][2]*m[2][1]) - m[0][1]*(m[1][0]*m[2][2]-m[1][2]*m[2][0]) + m[0][2]*(m[1][0]*m[2][1]-m[1][1]*m[2][0]);
    const D = det3(Am), col = (j) => Am.map((row, r) => row.map((v, cc) => cc === j ? bv[r] : v)), [a, b, cc] = [0,1,2].map(j => det3(col(j)) / D);
    const cx = a/2, cy = b/2, rr = Math.sqrt(cc + cx*cx + cy*cy), back = M.fitSphere({cx, cy, r: rr});
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    Cfit[i ? 'R' : 'L'] = {ellipse_px: [+(Math.max(...xs)-Math.min(...xs)).toFixed(1), +(Math.max(...ys)-Math.min(...ys)).toFixed(1)], centreErr_mm: +(len(sub(back, C))*10).toFixed(2), distErr_mm: +((len(back)-len(C))*10).toFixed(2)};
  });

  // D. sensitivity at a few body points: how far X moves for typical small errors
  const D = {}, Xs = {'shoulder R': W(21,-22,-12), 'elbow R (down)': W(23,-47,-12), 'wrist R (down)': W(24,-72,-10)};
  const rayFor = (C, X, Rr) => { const q = reflect(C, X); return q && {o: G.mirrorPoint(C, Rr ?? R, q.v), v: q.v}; };
  for (const [k, X] of Object.entries(Xs)){
    const r0 = Cs.map(C => rayFor(C, X)); if (!r0[0] || !r0[1]) { D[k] = 'not visible'; continue; }
    const rot = (v, deg) => { const ax = nrm([v[1], -v[0], 0]), th = deg*Math.PI/180; return nrm(add(mul(v, Math.cos(th)), mul(ax, Math.sin(th)))); };   // tilt a ray by deg
    const m = (r1, r2) => { const t = tri(r1, r2); return t ? +len(sub(t.p, X)).toFixed(1) : 'fail'; };
    D[k] = {
      'one ray off by 0.5 deg (about 1 crop pixel at 100 deg / 256 px)': m({...r0[0], v: rot(r0[0].v, 0.5)}, r0[1]),
      'one ray off by 2 deg (pose-model wobble)': m({...r0[0], v: rot(r0[0].v, 2)}, r0[1]),
      'left ball centre off by 3 mm sideways': m({...r0[0], o: add(r0[0].o, mul(Rt, 0.3))}, r0[1]),
      'ball size 76 mm instead of 80 (both)': (() => { const q = Cs.map(C => rayFor(C, X, 3.8)); return m(q[0], q[1]); })(),
      'X distance to ball L / R (cm)': Cs.map(C => +len(sub(X, C)).toFixed(1))};
  }
  // E. coverage: angle of each body point from each ball's current crop aim, and from the best (mean) aim; the crop's half-angle is viewFov/2 (diagonal a bit more)
  const E = {};
  Cs.forEach((C, i) => {
    const aimV = G.aimFor(i, C), vs = Object.entries(body).map(([k, w]) => [k, reflect(C, W(...w))]).filter(([, q]) => q);
    const mean = nrm(vs.reduce((s, [, q]) => add(s, q.v), [0,0,0])), ang = (a, b) => +(Math.acos(Math.min(1, dot(a, b))) * 180 / Math.PI).toFixed(0);
    E[i ? 'R' : 'L'] = {aim_vs_bodyCentre_deg: ang(aimV, mean), maxFromAim_deg: Math.max(...vs.map(([, q]) => ang(q.v, aimV))), maxFromCentre_deg: Math.max(...vs.map(([, q]) => ang(q.v, mean))),
      perPointFromAim: Object.fromEntries(vs.map(([k, q]) => [k, ang(q.v, aimV)]))};
  });
  return {E_coverage: E, geometry: {CL: CL.map(v => +v.toFixed(2)), CR: CR.map(v => +v.toFixed(2)), spacing: +len(sub(CR, CL)).toFixed(2), f: +f.toFixed(0), VW, VH, RIGU: U, crop_fov: G.viewFov(), key: S.steerKey, viewSize: s},
          A_math: A, B_pipeline: B, C_circle: Cfit, D_sensitivity_cm: D};
})();
JSON.stringify(window.__geo);
