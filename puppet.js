// MeCap puppet: shared by puppet.html (editor) and pixelizer.html (receiver display).
//   Rig        - the drawing (512 x 512) + its joints, saved in localStorage and synced between open pages (sync:false = a plain in-memory rig,
//                e.g. someone else's avatar on the dance floor); toFile() / fromFile() = the .mecap-rig.json format the gallery stores
//   RigCanvas  - a canvas that shows / edits a Rig ('draw' mode paints, 'rig' mode drags joints)
//   Puppet     - one avatar: the rig as hinged blocks, moved by tracked points (many of them can share a scene: dance.html)
//   PuppetView - three.js view: the drawing as blocks with a set depth, hinged at the joints and driven by the live skeleton
//                from the receiver's /view socket, plus optional geometry layers (puppet joints, MediaPipe input, balls, floor)
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

export const SZ = 512, CELL = 8, G = SZ / CELL;
// drawing pixels, figure facing you: its right side is on your left
export const DEF_J = {headTop:[256,36], neck:[256,128], shR:[200,142], shL:[312,142], elR:[170,226], elL:[342,226], wrR:[152,306], wrL:[360,306],
                      hipR:[228,300], hipL:[284,300], knR:[228,396], knL:[284,396], anR:[228,486], anL:[284,486]};
export const BONES = [['neck','headTop'],['shR','shL'],['shR','elR'],['elR','wrR'],['shL','elL'],['elL','wrL'],['hipR','hipL'],['shR','hipR'],['shL','hipL'],['hipR','knR'],['knR','anR'],['hipL','knL'],['knL','anL']];
// segs = [from, to, extend past 'to' (fraction)]: each block goes to the nearest of these bones (torso = inside the shoulder / hip quad)
export const PARTS = [
  {id:'torso', col:'#ffd35c'},
  {id:'head',  col:'#ff6bd6', pivot:'neck', parent:'torso', segs:[['neck','headTop',0.15]]},
  {id:'uArmR', col:'#5cc8ff', pivot:'shR', parent:'torso', segs:[['shR','elR',0]]},
  {id:'fArmR', col:'#2f6fde', pivot:'elR', parent:'uArmR', segs:[['elR','wrR',0.5]]},
  {id:'uArmL', col:'#5be28a', pivot:'shL', parent:'torso', segs:[['shL','elL',0]]},
  {id:'fArmL', col:'#1e9e55', pivot:'elL', parent:'uArmL', segs:[['elL','wrL',0.5]]},
  {id:'legR',  col:'#ff9f1a', pivot:'hipR', parent:'root', segs:[['hipR','knR',0],['knR','anR',0.3]]},
  {id:'legL',  col:'#c86b00', pivot:'hipL', parent:'root', segs:[['hipL','knL',0],['knL','anL',0.3]]},
];
export const PALETTE = ['#1b1b1f','#ffffff','#f2c9a0','#c68a5a','#7a4a2a','#e63946','#ff9f1a','#ffd35c','#5be28a','#1e9e55','#5cc8ff','#3b6fb6','#7b4fd6','#ff6bd6','#8b939c'];
// MediaPipe pose connections (the tracker's own skeleton)
const MP_CONNS = [[0,1],[1,2],[2,3],[3,7],[0,4],[4,5],[5,6],[6,8],[9,10],[11,12],[11,13],[13,15],[15,17],[15,19],[15,21],[17,19],[12,14],[14,16],[16,18],[16,20],[16,22],[18,20],[11,23],[12,24],[23,24],[23,25],[24,26],[25,27],[26,28],[27,29],[28,30],[29,31],[30,32],[27,31],[28,32]];
const KEY = 'mecap.puppet', VKEY = 'mecap.puppet.view';
let _dotTex = null;
function dotTexture(){ if (_dotTex) return _dotTex; const c = Object.assign(document.createElement('canvas'), {width: 64, height: 64}), x = c.getContext('2d'), g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.45, 'rgba(255,255,255,.9)'); g.addColorStop(0.6, 'rgba(255,255,255,.25)'); g.addColorStop(1, 'rgba(255,255,255,0)'); x.fillStyle = g; x.fillRect(0, 0, 64, 64);
  return _dotTex = new THREE.CanvasTexture(c); }

/* ------------------------------------------------------------------------------------------------ Rig: drawing + joints */
export class Rig extends EventTarget {
  constructor(opts = {}){
    super(); this.canvas = Object.assign(document.createElement('canvas'), {width: SZ, height: SZ}); this.ctx = this.canvas.getContext('2d', {willReadFrequently: true});
    this.J = structuredClone(DEF_J); this.undoStack = []; this._cells = null; this.sync = opts.sync !== false;
    if (this.sync) addEventListener('storage', e => { if (e.key === KEY) this.load(true); });      // another open page edited the drawing
  }
  // the gallery's file format: {format:'mecap-rig', v:1, name, J, img (PNG data URL)}; meta (name, id, ...) is merged in
  toFile(meta = {}){ return {format: 'mecap-rig', v: 1, ...meta, J: this.J, img: this.canvas.toDataURL('image/png')}; }
  async fromFile(o, quiet){
    if (!o || o.format !== 'mecap-rig' || typeof o.img !== 'string' || !o.J) throw new Error('not a MeCap rig file');
    const img = new Image(); img.src = o.img; await img.decode(); if (!quiet) this.pushUndo();
    this.J = {...DEF_J, ...o.J}; this.ctx.clearRect(0, 0, SZ, SZ); this.ctx.drawImage(img, 0, 0, SZ, SZ); this.changed(this.sync && !quiet); }
  async load(external){
    let s = null; try { s = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) {}
    if (s && s.img){ this.J = {...DEF_J, ...s.J}; const img = new Image(); img.src = s.img; await img.decode(); this.ctx.clearRect(0, 0, SZ, SZ); this.ctx.drawImage(img, 0, 0); }
    else if (!external) this.paintSample();
    this.changed(!external && !(s && s.img));
  }
  changed(save = true){
    this._cells = null; this.dispatchEvent(new Event('change'));
    if (save && this.sync){ clearTimeout(this._st); this._st = setTimeout(() => { try { localStorage.setItem(KEY, JSON.stringify({img: this.canvas.toDataURL(), J: this.J})); } catch (e) {} }, 400); }
  }
  pushUndo(){ this.undoStack.push({im: this.ctx.getImageData(0, 0, SZ, SZ), J: structuredClone(this.J)}); if (this.undoStack.length > 30) this.undoStack.shift(); }
  undo(){ const u = this.undoStack.pop(); if (u){ this.ctx.putImageData(u.im, 0, 0); this.J = u.J; this.changed(); } }
  clear(){ this.pushUndo(); this.ctx.clearRect(0, 0, SZ, SZ); this.changed(); }
  resetJoints(){ this.pushUndo(); this.J = structuredClone(DEF_J); this.changed(); }
  sample(){ this.pushUndo(); this.J = structuredClone(DEF_J); this.paintSample(); this.changed(); }
  async loadImage(file){
    const img = new Image(); img.src = URL.createObjectURL(file); await img.decode(); this.pushUndo(); const x = this.ctx;
    x.clearRect(0, 0, SZ, SZ); const k = Math.min(SZ / img.width, SZ / img.height), w = img.width * k, h = img.height * k; x.drawImage(img, (SZ - w) / 2, (SZ - h) / 2, w, h);
    const im = x.getImageData(0, 0, SZ, SZ), d = im.data; for (let i = 0; i < d.length; i += 4) if (d[i] > 225 && d[i+1] > 225 && d[i+2] > 225) d[i+3] = 0;   // white paper = empty
    x.putImageData(im, 0, 0); this.changed(); }
  line(a, b, tool, color, size){
    const x = this.ctx; x.save(); x.globalCompositeOperation = tool === 'erase' ? 'destination-out' : 'source-over'; x.strokeStyle = color; x.lineWidth = size; x.lineCap = x.lineJoin = 'round';
    x.beginPath(); x.moveTo(a[0], a[1]); x.lineTo(b[0] + 0.01, b[1]); x.stroke(); x.restore(); this.changed(false); }
  fill(px, py, hex){
    const x0 = px | 0, y0 = py | 0; if (x0 < 0 || y0 < 0 || x0 >= SZ || y0 >= SZ) return;
    const im = this.ctx.getImageData(0, 0, SZ, SZ), d = im.data, i0 = (y0 * SZ + x0) * 4, t = [d[i0], d[i0+1], d[i0+2], d[i0+3]], c = new THREE.Color(hex), f = [Math.round(c.r*255), Math.round(c.g*255), Math.round(c.b*255), 255];
    const same = i => t[3] < 30 ? d[i+3] < 30 : Math.abs(d[i]-t[0]) + Math.abs(d[i+1]-t[1]) + Math.abs(d[i+2]-t[2]) + Math.abs(d[i+3]-t[3]) < 60;
    if (f.every((v, k) => v === t[k])) return; const seen = new Uint8Array(SZ * SZ), st = [x0 + y0 * SZ];
    while (st.length){ const q = st.pop(), qx = q % SZ, qy = q / SZ | 0; if (seen[q]) continue; seen[q] = 1; const i = q * 4; if (!same(i)) continue;
      d[i] = f[0]; d[i+1] = f[1]; d[i+2] = f[2]; d[i+3] = 255; if (qx > 0) st.push(q - 1); if (qx < SZ - 1) st.push(q + 1); if (qy > 0) st.push(q - SZ); if (qy < SZ - 1) st.push(q + SZ); }
    this.ctx.putImageData(im, 0, 0); this.changed(); }
  // the sample figure, optionally recoloured (hue in degrees) so every dancer without a drawing looks different
  paintSample(hue = 0){
    const x = this.ctx, J = this.J; x.clearRect(0, 0, SZ, SZ); const R = (c, a, b, w, h) => { x.fillStyle = c; x.fillRect(a, b, w, h); };
    const limb = (c, a, b, w) => { x.strokeStyle = c; x.lineWidth = w; x.lineCap = 'square'; x.beginPath(); x.moveTo(a[0], a[1]); x.lineTo(b[0], b[1]); x.stroke(); };
    R('#f2c9a0', 216, 40, 80, 88); R('#5a3a22', 212, 32, 88, 26); R('#5a3a22', 212, 32, 12, 56); R('#5a3a22', 288, 32, 12, 56);
    R('#ffffff', 232, 72, 16, 10); R('#ffffff', 264, 72, 16, 10); R('#3b6fb6', 240, 72, 8, 10); R('#3b6fb6', 264, 72, 8, 10); R('#c0504d', 244, 104, 24, 8);
    R('#1e9e55', 204, 128, 104, 172); R('#e6e8ea', 244, 128, 24, 20);
    limb('#1e9e55', J.shR, J.elR, 30); limb('#1e9e55', J.shL, J.elL, 30); limb('#f2c9a0', J.elR, J.wrR, 26); limb('#f2c9a0', J.elL, J.wrL, 26);
    R('#f2c9a0', J.wrR[0] - 14, J.wrR[1] - 6, 28, 26); R('#f2c9a0', J.wrL[0] - 14, J.wrL[1] - 6, 28, 26);
    R('#3b4f86', 206, 300, 46, 176); R('#3b4f86', 260, 300, 46, 176); R('#2a2a2e', 202, 472, 54, 22); R('#2a2a2e', 256, 472, 54, 22);
    if (hue){ const t = Object.assign(document.createElement('canvas'), {width: SZ, height: SZ}), tx = t.getContext('2d'); tx.drawImage(this.canvas, 0, 0);
      x.clearRect(0, 0, SZ, SZ); x.filter = `hue-rotate(${hue}deg)`; x.drawImage(t, 0, 0); x.filter = 'none'; } }
  // every filled 8 x 8 cell -> one block, given to its nearest bone
  segDist(p, a, b, ext){ const bx = b[0] + (b[0] - a[0]) * ext, by = b[1] + (b[1] - a[1]) * ext, vx = bx - a[0], vy = by - a[1], l2 = vx*vx + vy*vy || 1;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / l2)); return Math.hypot(p[0] - a[0] - t*vx, p[1] - a[1] - t*vy); }
  torsoDist(p){ const J = this.J, q = [J.shR, J.shL, J.hipL, J.hipR]; let inside = false;
    for (let i = 0, j = 3; i < 4; j = i++){ const [xi, yi] = q[i], [xj, yj] = q[j]; if ((yi > p[1]) !== (yj > p[1]) && p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi) inside = !inside; }
    if (inside) return 0; let m = 1e9; for (let i = 0; i < 4; i++) m = Math.min(m, this.segDist(p, q[i], q[(i+1) % 4], 0)); return m; }
  partOf(p){ let best = 'torso', bd = this.torsoDist(p); if (bd === 0) return best;
    for (const P of PARTS) if (P.segs){ let d = 1e9; for (const [a, b, e] of P.segs) d = Math.min(d, this.segDist(p, this.J[a], this.J[b], e)); if (d < bd){ bd = d; best = P.id; } }
    return best; }
  cells(){
    if (this._cells) return this._cells;
    const d = this.ctx.getImageData(0, 0, SZ, SZ).data, cells = [];
    for (let gy = 0; gy < G; gy++) for (let gx = 0; gx < G; gx++){ let n = 0, r = 0, g = 0, b = 0;
      for (let y = gy*CELL; y < gy*CELL + CELL; y++) for (let x = gx*CELL; x < gx*CELL + CELL; x++){ const i = (y*SZ + x) * 4; if (d[i+3] > 40){ n++; r += d[i]; g += d[i+1]; b += d[i+2]; } }
      if (n >= CELL*CELL*0.3) cells.push({gx, gy, c: [r/n, g/n, b/n], part: this.partOf([gx*CELL + CELL/2, gy*CELL + CELL/2])}); }
    return this._cells = cells; }
}

/* ------------------------------------------------------------------------------------------------ RigCanvas: show / edit a Rig */
export class RigCanvas {
  // opts: mode 'draw' | 'rig', tools {tool, color, size} (shared object), guide, parts, bones (booleans; 'auto' = only in rig mode)
  constructor(canvas, rig, opts = {}){
    Object.assign(this, {canvas, rig, mode: 'draw', tools: {tool: 'pen', color: '#3b6fb6', size: 14}, guide: true, parts: 'auto', bones: 'auto'}, opts);
    canvas.width = canvas.height = SZ; this.x = canvas.getContext('2d'); this.dirty = true;
    rig.addEventListener('change', () => this.dirty = true);
    const toPx = e => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * SZ / r.width, (e.clientY - r.top) * SZ / r.height]; };
    let last = null, drag = null;
    canvas.style.touchAction = 'none';
    canvas.addEventListener('pointerdown', e => { canvas.setPointerCapture(e.pointerId); const p = toPx(e);
      if (this.mode === 'rig'){ let bd = 30; drag = null; for (const k in rig.J){ const d = Math.hypot(rig.J[k][0] - p[0], rig.J[k][1] - p[1]); if (d < bd){ bd = d; drag = k; } } if (drag) rig.pushUndo(); return; }
      rig.pushUndo(); const t = this.tools; if (t.tool === 'fill'){ rig.fill(p[0], p[1], t.color); return; } last = p; rig.line(p, p, t.tool, t.color, t.size); });
    canvas.addEventListener('pointermove', e => { const p = toPx(e);
      if (this.mode === 'rig'){ if (drag){ rig.J[drag] = [Math.max(0, Math.min(SZ, p[0])), Math.max(0, Math.min(SZ, p[1]))]; rig.changed(false); } return; }
      if (last){ const t = this.tools; rig.line(last, p, t.tool, t.color, t.size); last = p; } });
    const end = () => { if (last || drag){ last = null; drag = null; rig.changed(); } };
    canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end);
    const loop = () => { requestAnimationFrame(loop); if (this.dirty){ this.dirty = false; this.draw(); } }; loop();
  }
  setMode(m){ this.mode = m; this.dirty = true; this.canvas.style.cursor = m === 'rig' ? 'grab' : 'crosshair'; }
  draw(){
    const x = this.x, J = this.rig.J, on = v => v === 'auto' ? this.mode === 'rig' : !!v; x.clearRect(0, 0, SZ, SZ);
    if (this.guide && this.mode === 'draw'){ x.save(); x.globalAlpha = 0.14; x.fillStyle = x.strokeStyle = '#fff'; x.lineCap = 'round';
      const L = (a, b, w) => { x.lineWidth = w; x.beginPath(); x.moveTo(J[a][0], J[a][1]); x.lineTo(J[b][0], J[b][1]); x.stroke(); };
      x.fillRect(J.shR[0], J.shR[1] - 12, J.shL[0] - J.shR[0], J.hipR[1] - J.shR[1] + 12); x.beginPath(); x.arc(J.neck[0], (J.neck[1] + J.headTop[1]) / 2, (J.neck[1] - J.headTop[1]) / 2, 0, 7); x.fill();
      for (const [a, b] of [['shR','elR'],['elR','wrR'],['shL','elL'],['elL','wrL']]) L(a, b, 26); for (const [a, b] of [['hipR','knR'],['knR','anR'],['hipL','knL'],['knL','anL']]) L(a, b, 40);
      x.globalAlpha = 0.4; x.fillStyle = '#4fc3c8'; x.fillRect(0, J.anR[1] + 6, SZ, 2); x.restore(); }
    x.drawImage(this.rig.canvas, 0, 0);
    if (on(this.parts)){ const col = Object.fromEntries(PARTS.map(p => [p.id, p.col])); x.globalAlpha = 0.45; for (const c of this.rig.cells()){ x.fillStyle = col[c.part]; x.fillRect(c.gx*CELL, c.gy*CELL, CELL, CELL); } x.globalAlpha = 1; }
    if (on(this.bones)){ const big = this.mode === 'rig';
      x.strokeStyle = 'rgba(255,255,255,.9)'; x.lineWidth = big ? 2.5 : 2; for (const [a, b] of BONES){ x.beginPath(); x.moveTo(J[a][0], J[a][1]); x.lineTo(J[b][0], J[b][1]); x.stroke(); }
      for (const k in J){ x.fillStyle = k.endsWith('R') ? '#5cc8ff' : k.endsWith('L') ? '#5be28a' : '#ff6bd6'; x.beginPath(); x.arc(J[k][0], J[k][1], big ? 9 : 5, 0, 7); x.fill(); x.strokeStyle = '#000'; x.lineWidth = 1.5; x.stroke(); } }
  }
}

/* ------------------------------------------------------------------------------------------------ Puppet: one avatar */
const SWAP = {11:12, 12:11, 13:14, 14:13, 15:16, 16:15, 17:18, 18:17, 19:20, 20:19, 21:22, 22:21, 23:24, 24:23, 25:26, 26:25, 27:28, 28:27, 29:30, 30:29, 31:32, 32:31, 1:4, 4:1, 2:5, 5:2, 3:6, 6:3, 7:8, 8:7, 9:10, 10:9};
const Mr = new THREE.Matrix4().makeBasis(new THREE.Vector3(-1,0,0), new THREE.Vector3(0,1,0), new THREE.Vector3(0,0,1));
export const DEF_VIEW = {mirror: true, lean: true, depthPx: 10, headPx: 30, layers: {fill: true, joints: true, input: true, balls: true, floor: true}};
export function loadViewSettings(){ try { const s = JSON.parse(localStorage.getItem(VKEY) || 'null'); if (s) return {...DEF_VIEW, ...s, layers: {...DEF_VIEW.layers, ...s.layers}}; } catch (e) {} return structuredClone(DEF_VIEW); }
const BOX = new THREE.BoxGeometry(1, 1, 1), BLOCK_MAT = new THREE.MeshLambertMaterial();

// A rig turned into hinged blocks, moved by tracked points. Shared by the single-person PuppetView and the dance floor (one Puppet per dancer).
// set = {mirror, lean, depthPx, headPx}. group is what you place in a scene.
export class Puppet {
  constructor(rig, set){ this.rig = rig; this.set = set; this.group = new THREE.Group(); this.pup = null; this.cur = {}; this.curRt = new THREE.Quaternion(); this.top = 40; this.height = 60; }
  to3(p){ return new THREE.Vector3((p[0] - SZ/2) / CELL, (SZ - p[1]) / CELL, 0); }
  build(){
    const J = this.rig.J, cells = this.rig.cells(), to3 = p => this.to3(p);
    if (this.pup){ this.group.remove(this.pup.root); this.pup.root.traverse(o => o.isInstancedMesh && o.dispose()); }
    const root = new THREE.Group(), groups = {}, piv = {root: new THREE.Vector3(), torso: to3(J.hipR).add(to3(J.hipL)).multiplyScalar(0.5)};
    for (const P of PARTS) if (P.pivot) piv[P.id] = to3(J[P.pivot]);
    for (const P of PARTS) groups[P.id] = new THREE.Group();
    for (const P of PARTS){ const par = P.parent || 'root'; (par === 'root' ? root : groups[par]).add(groups[P.id]); groups[P.id].position.copy(piv[P.id]).sub(piv[par]); }
    const m4 = new THREE.Matrix4(), q0 = new THREE.Quaternion(), col = new THREE.Color(), dz = {torso: this.set.depthPx / CELL, head: this.set.headPx / CELL, limb: Math.max(0.5, this.set.depthPx * 0.8 / CELL)};
    for (const P of PARTS){ const mine = cells.filter(c => c.part === P.id); if (!mine.length) continue;
      const z = dz[P.id] ?? dz.limb, im = new THREE.InstancedMesh(BOX, BLOCK_MAT, mine.length);
      mine.forEach((c, k) => { m4.compose(new THREE.Vector3(c.gx + 0.5 - G/2, G - c.gy - 0.5, 0).sub(piv[P.id]), q0, new THREE.Vector3(1, 1, z)); im.setMatrixAt(k, m4); im.setColorAt(k, col.setRGB(c.c[0]/255, c.c[1]/255, c.c[2]/255, THREE.SRGBColorSpace)); });
      groups[P.id].add(im); }
    const legs = cells.filter(c => c.part.startsWith('leg')), base = legs.length ? legs : cells;   // stiff legs stand on the floor
    root.position.y = base.length ? -Math.min(...base.map(c => G - c.gy - 1)) : -to3(J.anR).y;
    this.group.add(root);
    const dir = (a, b) => to3(J[b]).sub(to3(J[a])).normalize(), rel = (a, b) => to3(J[b]).sub(to3(J[a]));
    this.pup = {root, groups, rest: {uArmR: dir('shR','elR'), fArmR: dir('elR','wrR'), uArmL: dir('shL','elL'), fArmL: dir('elL','wrL')},
                off: {headTop: rel('neck','headTop'), wrR: rel('elR','wrR'), wrL: rel('elL','wrL'), knR: rel('hipR','knR'), anR: rel('hipR','anR'), knL: rel('hipL','knL'), anL: rel('hipL','anL')}};
    this.top = cells.length ? Math.max(...cells.map(c => G - c.gy)) + root.position.y : 40; this.height = Math.max(20, this.top) * 1.15;
  }
  dispose(){ if (this.pup) this.pup.root.traverse(o => o.isInstancedMesh && o.dispose()); this.group.removeFromParent(); this.pup = null; }
  // tracked point i in puppet space (puppet faces +z, its right is -x); mirror swaps sides so the puppet copies you like a mirror
  q(pts, i){ if (!pts) return null; const m = this.set.mirror, p = pts[m ? SWAP[i] ?? i : i]; return p ? new THREE.Vector3(m ? p[0] : -p[0], p[1], -p[2]) : null; }
  targets(pts, t, now){
    if (!pts || now - t > 1500) return null;
    const sR = this.q(pts, 12), sL = this.q(pts, 11), hR = this.q(pts, 24), hL = this.q(pts, 23); if (!sR || !sL) return null;
    const Rr = sR.clone().sub(sL).normalize(), U = hR && hL ? sR.clone().add(sL).sub(hR).sub(hL).normalize() : new THREE.Vector3(0, 1, 0);
    U.sub(Rr.clone().multiplyScalar(U.dot(Rr))).normalize(); const F = new THREE.Vector3().crossVectors(U, Rr);
    const Rt = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(Rr, U, F).multiply(Mr)), inv = Rt.clone().invert();
    const d = (a, b) => { const A = this.q(pts, a), B = this.q(pts, b); return A && B ? B.sub(A).normalize().applyQuaternion(inv) : null; };
    return {Rt, sMid: sR.clone().add(sL).multiplyScalar(0.5), sW: sR.distanceTo(sL), dir: {uArmR: d(12, 14), fArmR: d(14, 16), uArmL: d(11, 13), fArmL: d(13, 15)}};
  }
  demo(t){ const a = 0.35 + 1.1 * (0.5 + 0.5 * Math.sin(t * 1.6)), b = 0.35 + 1.1 * (0.5 + 0.5 * Math.sin(t * 1.6 + 2)), v = (x, y) => new THREE.Vector3(x, y, 0.15).normalize();
    return {Rt: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.sin(t * 0.7) * 0.25, Math.sin(t * 0.9) * 0.06)),
            dir: {uArmR: v(-Math.sin(a), -Math.cos(a)), fArmR: v(-Math.sin(a * 1.3), -Math.cos(a * 1.3)), uArmL: v(Math.sin(b), -Math.cos(b)), fArmL: v(Math.sin(b * 1.3), -Math.cos(b * 1.3))}}; }
  // turn the blocks toward the targets; returns the puppet's joints in the world ({jp, T}) or null if nothing is built yet
  pose(tg){
    const pup = this.pup; if (!pup) return null;
    const k = 0.35, Gp = pup.groups, I = new THREE.Quaternion();
    this.curRt.slerp(tg.Rt, k);
    for (const key of ['uArmR','fArmR','uArmL','fArmL']){ const v = tg.dir[key]; if (!v) continue; this.cur[key] = this.cur[key] ? this.cur[key].lerp(v, k).normalize() : v.clone(); }
    // the skeleton is measured from the head (the camera rides on it): lean on = torso turns, head stays; lean off = torso upright, head counter-turns
    const T = this.set.lean ? I.clone().slerp(this.curRt, 0.8) : I.clone(); Gp.torso.quaternion.copy(T);
    Gp.head.quaternion.copy(this.set.lean ? T.clone().invert() : I.clone().slerp(this.curRt.clone().invert(), 0.8));
    for (const s of ['R','L']){ const u = this.cur['uArm' + s], f = this.cur['fArm' + s]; if (!u || !f) continue;
      const qU = new THREE.Quaternion().setFromUnitVectors(pup.rest['uArm' + s], u), qF = new THREE.Quaternion().setFromUnitVectors(pup.rest['fArm' + s], f);
      Gp['uArm' + s].quaternion.copy(qU); Gp['fArm' + s].quaternion.copy(qU.clone().invert().multiply(qF)); }
    this.group.updateWorldMatrix(true, true);
    const W = g => g.getWorldPosition(new THREE.Vector3()), at = (g, v) => g.localToWorld(v.clone()), o = pup.off;
    return {T, jp: {neck: W(Gp.head), headTop: at(Gp.head, o.headTop), shR: W(Gp.uArmR), elR: W(Gp.fArmR), wrR: at(Gp.fArmR, o.wrR), shL: W(Gp.uArmL), elL: W(Gp.fArmL), wrL: at(Gp.fArmL, o.wrL),
                  hipR: W(Gp.legR), knR: at(Gp.legR, o.knR), anR: at(Gp.legR, o.anR), hipL: W(Gp.legL), knL: at(Gp.legL, o.knL), anL: at(Gp.legL, o.anL)}};
  }
}

// The puppet's joints as bones + dots (neon: coloured dots with a soft glow). update(jp) takes the world positions Puppet.pose returned; add .group to the scene root.
export class JointLayer {
  constructor(neon){
    const mat = c => new THREE.LineBasicMaterial({color: c, depthTest: false, transparent: true});
    this.lines = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(BONES.length * 6), 3)), mat('#ffffff'));
    this.dots = new THREE.InstancedMesh(new THREE.SphereGeometry(0.9, 10, 8), new THREE.MeshBasicMaterial({color: neon ? '#ffffff' : '#ff6bd6', depthTest: false, transparent: true}), 14);
    this.group = new THREE.Group().add(this.lines, this.dots); this.glow = null; this.m = new THREE.Matrix4();
    if (neon){   // joint colours: centre magenta, puppet's right cyan, left green, legs yellow; each with a soft additive halo
      this.lines.material.opacity = 0.55; const cols = ['#ff2bd6','#ff2bd6','#2de2ff','#2de2ff','#2de2ff','#2bff88','#2bff88','#2bff88','#f5ff3b','#f5ff3b','#f5ff3b','#f5ff3b','#f5ff3b','#f5ff3b'], c = new THREE.Color();
      this.glow = new THREE.InstancedMesh(new THREE.SphereGeometry(2.4, 12, 10), new THREE.MeshBasicMaterial({transparent: true, opacity: 0.22, depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending}), 14);
      cols.forEach((h, i) => { this.dots.setColorAt(i, c.set(h)); this.glow.setColorAt(i, c.set(h)); }); this.glow.renderOrder = 9; this.glow.frustumCulled = false; this.group.add(this.glow); }
    for (const o of [this.lines, this.dots]) o.renderOrder = 10, o.frustumCulled = false;
  }
  update(jp){
    const a = this.lines.geometry.attributes.position; BONES.forEach(([p, q], i) => { a.setXYZ(2*i, ...jp[p].toArray()); a.setXYZ(2*i+1, ...jp[q].toArray()); }); a.needsUpdate = true;
    Object.values(jp).forEach((v, i) => { this.m.makeTranslation(v.x, v.y, v.z); this.dots.setMatrixAt(i, this.m); if (this.glow) this.glow.setMatrixAt(i, this.m); });
    this.dots.instanceMatrix.needsUpdate = true; if (this.glow) this.glow.instanceMatrix.needsUpdate = true;
  }
  dispose(){ this.group.removeFromParent(); this.lines.geometry.dispose(); this.dots.dispose(); this.glow && this.glow.dispose(); }
}

/* ------------------------------------------------------------------------------------------------ PuppetView: the 3D puppet on its own */
export class PuppetView {
  // opts: onLog(lines[]), onStatus({live, fps, n, stale}), background colour, style 'neon' (dot floor, glowing joints, wire balls), hide: layer names never shown
  constructor(container, rig, opts = {}){
    this.rig = rig; this.opts = opts; this.set = loadViewSettings();
    const r = this.renderer = new THREE.WebGLRenderer({antialias: true}); r.setPixelRatio(Math.min(2, devicePixelRatio)); container.append(r.domElement);
    r.domElement.style.cssText = 'display:block;width:100%;height:100%';
    const sc = this.scene = new THREE.Scene(); sc.background = new THREE.Color(opts.background || '#08090b');
    this.cam = new THREE.PerspectiveCamera(38, 1, 0.5, 2000); this.cam.position.set(18, 40, 120);
    this.ctl = new OrbitControls(this.cam, r.domElement); this.ctl.target.set(0, 30, 0); this.ctl.enableDamping = true;
    sc.add(new THREE.HemisphereLight('#ffffff', '#3a3f48', 1.25)); const sun = new THREE.DirectionalLight('#ffffff', 1.7); sun.position.set(40, 70, 60); sc.add(sun);
    const neon = this.neon = opts.style === 'neon'; this.hide = new Set(opts.hide || []);
    this.floor = new THREE.Group(); sc.add(this.floor);
    if (neon) this.floor.add(neonFloor(84)); else this.floor.add(new THREE.GridHelper(140, 28, '#4fc3c8', '#1d2229'));
    this.puppet = new Puppet(rig, this.set); sc.add(this.puppet.group);
    // geometry layers drawn over the puppet
    const lineMat = c => new THREE.LineBasicMaterial({color: c, depthTest: false, transparent: true});
    const dotMat = c => new THREE.MeshBasicMaterial({color: c, depthTest: false, transparent: true});
    this.joints = new JointLayer(neon); this.jLayer = this.joints.group;
    this.iLines = new THREE.LineSegments(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(MP_CONNS.length * 6), 3)), lineMat('#4fc3c8'));
    this.iDots = new THREE.InstancedMesh(new THREE.SphereGeometry(0.7, 8, 6), dotMat('#bff6f8'), 33); this.iLayer = new THREE.Group().add(this.iLines, this.iDots);
    for (const o of [this.iLines, this.iDots]) o.renderOrder = 10, o.frustumCulled = false;
    const ballMat = neon ? new THREE.MeshBasicMaterial({color: '#e9ecef', wireframe: true, transparent: true, opacity: 0.45}) : new THREE.MeshPhongMaterial({color: '#c9ced6', specular: '#ffffff', shininess: 90, transparent: true, opacity: 0.85});
    this.balls = [0, 1].map(() => new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), ballMat)); this.bLayer = new THREE.Group().add(...this.balls);
    sc.add(this.jLayer, this.iLayer, this.bLayer);
    this.pupH = 60; this.live = {pts: null, t: 0, stale: false, Cs: null, ballMm: 80}; this.fps = [];
    new ResizeObserver(() => this.fit()).observe(container); this.container = container;
    rig.addEventListener('change', () => { clearTimeout(this._bt); this._bt = setTimeout(() => this.build(), 120); });
    this.connect(); this.applyLayers(); this.build(); this.fit();
    const loop = () => { requestAnimationFrame(loop); this.tick(); }; loop();
  }
  save(){ try { localStorage.setItem(VKEY, JSON.stringify(this.set)); } catch (e) {} }
  setOption(k, v){ this.set[k] = v; this.save(); if (k === 'depthPx' || k === 'headPx') this.build(); }
  setLayer(k, v){ this.set.layers[k] = v; this.save(); this.applyLayers(); }
  applyLayers(){ const L = this.set.layers, on = k => L[k] && !this.hide.has(k); if (this.puppet.pup) this.puppet.pup.root.visible = on('fill'); this.jLayer.visible = on('joints'); this.iLayer.visible = on('input'); this.bLayer.visible = on('balls'); this.floor.visible = on('floor'); }
  frame(){ const c = this.cam, vf = THREE.MathUtils.degToRad(c.fov) / 2, hf = Math.atan(Math.tan(vf) * c.aspect), need = this.pupH * 0.66;
    const dist = Math.max(need / Math.tan(vf), need * 0.95 / Math.tan(hf)), d = c.position.clone().sub(this.ctl.target).normalize(); c.position.copy(this.ctl.target).add(d.multiplyScalar(dist)); }
  fit(){ const w = this.container.clientWidth, h = this.container.clientHeight; if (!w || !h) return; this.renderer.setSize(w, h, false); this.cam.aspect = w / h; this.cam.updateProjectionMatrix(); this.frame(); }
  build(){ this.puppet.build(); this.ctl.target.set(0, this.puppet.top * 0.55, 0); this.pupH = this.puppet.height; this.frame(); this.applyLayers(); }
  connect(){
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/view');
    ws.onopen = () => this.opts.onLog && this.opts.onLog(['(connected to the receiver)']);
    ws.onmessage = e => { const m = JSON.parse(e.data);
      if (m.cmd === 'view'){ Object.assign(this.live, {pts: m.pts, stale: m.stale, Cs: m.Cs, ballMm: m.ballMm || 80, t: performance.now()}); this.fps.push(this.live.t); }
      else if (m.cmd === 'log' && this.opts.onLog) this.opts.onLog(m.lines || [m.line]); };
    ws.onclose = () => { this.opts.onLog && this.opts.onLog(['(receiver not reachable, retrying…)']); setTimeout(() => this.connect(), 1500); };
  }
  q(i){ return this.puppet.q(this.live.pts, i); }
  tick(){
    const now = performance.now(); while (this.fps.length && now - this.fps[0] > 1000) this.fps.shift();
    let tg = this.puppet.targets(this.live.pts, this.live.t, now); const live = !!tg; if (!tg) tg = this.puppet.demo(now / 1000);
    if (this.opts.onStatus) this.opts.onStatus({live, fps: this.fps.length, stale: this.live.stale, ever: !!this.live.t, n: this.live.pts ? this.live.pts.filter(Boolean).length : 0});
    const r = this.puppet.pose(tg);
    if (r){ const {jp, T} = r;
      if (this.jLayer.visible) this.joints.update(jp);
      // a copy of the tracker's own skeleton (MediaPipe points as triangulated), scaled to the puppet's shoulders and turned like its torso
      const showIn = live && (this.iLayer.visible || this.bLayer.visible); this.iLines.visible = this.iDots.visible = this.balls[0].visible = this.balls[1].visible = showIn;
      if (showIn){ const sMidP = jp.shR.clone().add(jp.shL).multiplyScalar(0.5), kS = jp.shR.distanceTo(jp.shL) / Math.max(0.05, tg.sW), Rin = T.clone().multiply(tg.Rt.clone().invert());
        const map = v => v.clone().sub(tg.sMid).multiplyScalar(kS).applyQuaternion(Rin).add(sMidP);
        const pts = Array.from({length: 33}, (_, i) => { const v = this.q(i); return v ? map(v) : null; });
        const a = this.iLines.geometry.attributes.position; MP_CONNS.forEach(([p, q], i) => { const A = pts[p], B = pts[q]; if (A && B){ a.setXYZ(2*i, A.x, A.y, A.z); a.setXYZ(2*i+1, B.x, B.y, B.z); } else { a.setXYZ(2*i, 0, -999, 0); a.setXYZ(2*i+1, 0, -999, 0); } }); a.needsUpdate = true;
        const m = new THREE.Matrix4(); pts.forEach((v, i) => { m.makeTranslation(v ? v.x : 0, v ? v.y : -999, v ? v.z : 0); this.iDots.setMatrixAt(i, m); }); this.iDots.instanceMatrix.needsUpdate = true;
        const Cs = this.live.Cs; [0, 1].forEach(i => { const c = Cs && Cs[i]; if (!c){ this.balls[i].visible = false; return; }
          const v = new THREE.Vector3(this.set.mirror ? c[0] : -c[0], c[1], -c[2]); this.balls[i].position.copy(map(v)); this.balls[i].scale.setScalar(this.live.ballMm / 2000 * kS); });
        if (!this.iLayer.visible) this.iLines.visible = this.iDots.visible = false; if (!this.bLayer.visible) this.balls[0].visible = this.balls[1].visible = false; }
    }
    this.ctl.update(); this.renderer.render(this.scene, this.cam);
  }
}

// halftone floor: a disc of round dots that fade out toward the edge (cyan centre, violet, magenta rim)
export function neonFloor(R, step = 3.5, size = Math.max(1.5, step * 0.43)){
  const pos = [], col = [], c = new THREE.Color();
  for (let x = -R; x <= R; x += step) for (let z = -R; z <= R; z += step){ const r = Math.hypot(x, z); if (r > R) continue; pos.push(x, 0, z); const f = 1 - r / R;
    c.set(r < R * 0.36 ? '#2de2ff' : r < R * 0.69 ? '#8a5cff' : '#ff2bd6').multiplyScalar(0.25 + 0.75 * f * f); col.push(c.r, c.g, c.b); }
  const g = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)).setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return new THREE.Points(g, new THREE.PointsMaterial({size, map: dotTexture(), vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending}));
}
