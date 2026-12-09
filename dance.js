// MeCap dance floor (dance.html): everyone who is tracking right now, rendered together in one 3D scene, plus the avatar gallery and editor.
//   - /floor websocket (gallery.py): a roster, then every dancer's frames as plain numbers (33 points in mm + ball centres); no video.
//   - each dancer is one Puppet (puppet.js) built from that person's saved avatar (/gallery/rig/<id>), standing on its own spot of the floor,
//     turning to face you as you orbit, with a name tag. Click one to zoom in; your own opens the editor.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Rig, RigCanvas, Puppet, JointLayer, neonFloor, PALETTE, DEF_VIEW } from './puppet.js';
import { me, setMe, saveAvatar, downloadRig } from './me.js';

const $ = id => document.getElementById(id);
const SET = structuredClone(DEF_VIEW), SP = 70, ABSENT = -32768, MAX_GHOSTS = 60;
const hash01 = s => { let h = 2166136261; for (const c of s){ h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967296; };
const api = (path, opt) => fetch('/gallery' + path, opt);
let toastT = 0; const toast = (t, ms = 2400) => { const e = $('toast'); e.textContent = t; e.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => e.classList.remove('on'), ms); };

/* ------------------------------------------------------------ scene */
const renderer = new THREE.WebGLRenderer({antialias: true}); renderer.setPixelRatio(Math.min(2, devicePixelRatio)); $('view').append(renderer.domElement);
renderer.domElement.style.cssText = 'display:block;width:100%;height:100%';
const scene = new THREE.Scene(); scene.background = new THREE.Color('#000000');
const cam = new THREE.PerspectiveCamera(38, 1, 0.5, 8000); cam.position.set(20, 70, 190);
const ctl = new OrbitControls(cam, renderer.domElement); ctl.enableDamping = true; ctl.maxPolarAngle = Math.PI * 0.49; ctl.minDistance = 30; ctl.maxDistance = 4000; ctl.target.set(0, 26, 0);
scene.add(new THREE.HemisphereLight('#ffffff', '#3a3f48', 1.25)); const sun = new THREE.DirectionalLight('#ffffff', 1.7); sun.position.set(40, 90, 70); scene.add(sun);
let shift = 0;                                                    // px: the avatar drawer covers the right side, so the view is moved left to keep the scene centred in what is left
const fit = () => { renderer.setSize(innerWidth, innerHeight, false); cam.aspect = innerWidth / innerHeight; if (shift) cam.setViewOffset(innerWidth, innerHeight, shift, 0, innerWidth, innerHeight); else cam.clearViewOffset(); cam.updateProjectionMatrix(); };
addEventListener('resize', fit); fit();

// floor: neon dots, a disc big enough for the rings of dancers
let floorMesh = null, floorRings = -1;
function setFloor(rings){
  if (rings === floorRings) return; floorRings = rings; if (floorMesh){ scene.remove(floorMesh); floorMesh.geometry.dispose(); }
  const R = Math.max(110, (rings + 1) * SP + 40); const step = Math.max(3.5, R / 60); floorMesh = neonFloor(R, step, step * 0.75); scene.add(floorMesh); }
// spots: the middle, then rings of 6, 12, 18 ... (about SP apart)
const ringOf = k => { let r = 0, n = 1, i = k; while (i >= n){ i -= n; r++; n = 6 * r; } return r; };
const slotXZ = k => { const r = ringOf(k); if (!r) return [0, 0]; const i = k - (1 + 3 * r * (r - 1)), a = i / (6 * r) * Math.PI * 2 + r * 0.6; return [Math.cos(a) * r * SP, Math.sin(a) * r * SP]; };

/* ------------------------------------------------------------ avatars */
const rigs = new Map();                                           // id -> {id, name, rev, saved}: every saved avatar on the hub
const fileCache = new Map();                                      // id -> {rev, o}
async function rigFile(id){
  if (!rigs.has(id)) throw new Error('no saved avatar');
  const rev = rigs.get(id).rev, c = fileCache.get(id); if (c && c.rev === rev) return c.o;
  const r = await api('/rig/' + id); if (!r.ok) throw new Error('fetch failed'); const o = await r.json(); fileCache.set(id, {rev: o.rev, o}); return o; }
const myRig = new Rig(); await myRig.load();                       // your own drawing: the same one the Pixelizer edits
let bt = 0; myRig.addEventListener('change', () => { clearTimeout(bt); bt = setTimeout(() => { for (const d of dancers.values()) if (d.rig === myRig) d.rebuild(); }, 120); });

const dancers = new Map(), slots = [], layers = {joints: true, names: true, saved: false};
const TAG = {live: '#2bff88', idle: '#f5ff3b', away: '#6b7280', saved: '#8a5cff'};
class Dancer {
  constructor(id){
    this.id = id; this.name = ''; this.rigId = null; this.rig = null; this.pts = null; this.t = 0; this.seen = performance.now(); this.ghost = false; this.state = ''; this.tagName = null; this.phase = hash01(id) * 20; this.yaw = 0; this.tok = 0;
    this.slot = slots.indexOf(null); if (this.slot < 0) this.slot = slots.length; slots[this.slot] = this;
    const [x, z] = slotXZ(this.slot); this.pos = new THREE.Vector3(x, 0, z);
    this.puppet = new Puppet(null, SET); this.puppet.group.position.copy(this.pos); scene.add(this.puppet.group);
    this.joints = new JointLayer(true); scene.add(this.joints.group);
    this.hit = new THREE.Mesh(new THREE.CylinderGeometry(24, 24, 72, 8), new THREE.MeshBasicMaterial({visible: false})); this.hit.userData.dancer = this; this.puppet.group.add(this.hit);   // click target
    this.cv = Object.assign(document.createElement('canvas'), {width: 512, height: 128}); this.tex = new THREE.CanvasTexture(this.cv); this.tex.colorSpace = THREE.SRGBColorSpace;
    this.tag = new THREE.Sprite(new THREE.SpriteMaterial({map: this.tex, transparent: true, depthTest: false})); this.tag.renderOrder = 20; this.tag.scale.set(48, 12, 1); scene.add(this.tag);
    this.setRig(id);
  }
  async setRig(rigId){                                            // wear this avatar: yours is the live drawing, others come from the gallery, nobody's = the sample figure in a colour of their own
    this.rigId = rigId; const tok = ++this.tok;
    if (rigId === me().id) this.rig = myRig;
    else { const rig = new Rig({sync: false}); try { await rig.fromFile(await rigFile(rigId), true); } catch (e) { rig.paintSample(Math.round(hash01(rigId) * 360)); rig.changed(false); }
      if (tok !== this.tok || this.dead) return; this.rig = rig; }
    this.rebuild(); }
  rebuild(){ if (!this.rig) return; this.puppet.rig = this.rig; this.puppet.build(); this.hit.position.y = this.puppet.top / 2; this.hit.scale.y = Math.max(0.3, this.puppet.top / 72); }
  drawTag(state){
    const x = this.cv.getContext('2d'), label = this.name || ('dancer ' + this.id.slice(0, 4)), col = TAG[state]; this.state = state; this.tagName = this.name;
    let fs = 54; x.font = `700 ${fs}px system-ui,sans-serif`; while (fs > 26 && x.measureText(label).width > 360){ fs -= 2; x.font = `700 ${fs}px system-ui,sans-serif`; }
    const w = Math.min(500, x.measureText(label).width + 100), x0 = (512 - w) / 2; x.clearRect(0, 0, 512, 128);
    x.fillStyle = 'rgba(0,0,0,.66)'; x.strokeStyle = col; x.lineWidth = 4; x.beginPath(); x.roundRect(x0, 22, w, 84, 42); x.fill(); x.stroke();
    x.fillStyle = col; x.shadowColor = col; x.shadowBlur = 14; x.beginPath(); x.arc(x0 + 40, 64, 12, 0, 7); x.fill(); x.shadowBlur = 0;
    x.fillStyle = '#fff'; x.textBaseline = 'middle'; x.fillText(label, x0 + 68, 67); this.tex.needsUpdate = true; }
  update(now, cx, cz){
    const live = !!this.pts && now - this.t < 1500, state = this.ghost ? 'saved' : live ? 'live' : now - this.seen > 3000 ? 'away' : 'idle';
    if (state !== this.state || this.name !== this.tagName) this.drawTag(state);
    const g = this.puppet.group, want = Math.atan2(cx - this.pos.x, cz - this.pos.z); let dy = want - this.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy)); this.yaw += dy * 0.12; g.rotation.y = this.yaw;   // turn toward the viewer
    let tg = live ? this.puppet.targets(this.pts, this.t, now) : null; if (!tg) tg = this.puppet.demo(now / 1000 + this.phase);
    const r = this.puppet.pose(tg); this.joints.group.visible = layers.joints; if (r && layers.joints) this.joints.update(r.jp);
    this.tag.visible = layers.names; this.tag.position.set(this.pos.x, this.puppet.top + 11, this.pos.z); this.live = state === 'live'; }
  dispose(){ this.dead = true; slots[this.slot] = null; this.puppet.dispose(); this.joints.dispose(); scene.remove(this.tag); this.tex.dispose(); this.tag.material.dispose(); this.hit.geometry.dispose(); }
}
function layout(){ let top = 0; slots.forEach((d, k) => { if (d) top = k; }); setFloor(ringOf(top)); if (autoFrame) frameAll(); refresh(); }
function add(id, ghost = false){ const d = new Dancer(id); d.ghost = ghost; dancers.set(id, d); layout(); return d; }
function drop(id){ const d = dancers.get(id); if (!d) return; d.dispose(); dancers.delete(id); syncGhosts(); layout(); }
function syncGhosts(){                                            // saved avatars that are not dancing right now stand about with idle motion
  if (!layers.saved){ for (const d of [...dancers.values()]) if (d.ghost){ d.dispose(); dancers.delete(d.id); } return; }
  let n = [...dancers.values()].filter(d => d.ghost).length;
  for (const r of rigs.values()) if (!dancers.has(r.id) && n < MAX_GHOSTS){ const d = add(r.id, true); d.name = r.name; n++; }
  for (const d of [...dancers.values()]) if (d.ghost && !rigs.has(d.id)){ d.dispose(); dancers.delete(d.id); } }

/* ------------------------------------------------------------ the camera */
let tween = null, autoFrame = true;
const flyTo = (tgt, pos, ms = 700) => { tween = {t0: performance.now(), ms, fp: cam.position.clone(), ft: ctl.target.clone(), tp: pos, tt: tgt}; };
function frameAll(ms = 700){
  let far = 0; for (const d of dancers.values()) far = Math.max(far, Math.hypot(d.pos.x, d.pos.z));
  const vf = THREE.MathUtils.degToRad(cam.fov / 2), hf = Math.atan(Math.tan(vf) * cam.aspect), dist = Math.max(140, (far + 50) / Math.sin(Math.min(vf, hf)) * 0.8);
  const tgt = new THREE.Vector3(0, 26, 0); flyTo(tgt, tgt.clone().add(new THREE.Vector3(0.12, 0.55, 1).normalize().multiplyScalar(dist)), ms); }
function focus(d){
  autoFrame = false; const tgt = new THREE.Vector3(d.pos.x, d.puppet.top * 0.5, d.pos.z), out = new THREE.Vector3(cam.position.x - tgt.x, 0, cam.position.z - tgt.z).normalize();
  flyTo(tgt, tgt.clone().add(out.multiplyScalar(Math.max(100, d.puppet.height * 2.6))).add(new THREE.Vector3(0, 12, 0))); }
ctl.addEventListener('start', () => { autoFrame = false; tween = null; });
const rc = new THREE.Raycaster(), ndc = new THREE.Vector2(); let down = null;                    // a click (not a drag) on an avatar
renderer.domElement.addEventListener('pointerdown', e => down = [e.clientX, e.clientY]);
renderer.domElement.addEventListener('pointerup', e => {
  if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return; down = null;
  ndc.set(e.clientX / innerWidth * 2 - 1, -(e.clientY / innerHeight) * 2 + 1); rc.setFromCamera(ndc, cam);
  const hit = rc.intersectObjects([...dancers.values()].map(d => d.hit), false)[0]; if (hit){ const d = hit.object.userData.dancer; focus(d); openAvatar(d.rigId || d.id, d.name); } });

/* ------------------------------------------------------------ live feed */
let sock = null, recOn = false, connected = false;
function connect(){
  const ws = sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/floor');
  ws.onopen = () => { connected = true; refresh(); };
  ws.onmessage = e => { const m = JSON.parse(e.data);
    if (m.cmd === 'dance') onFrame(m);
    else if (m.cmd === 'roster') onRoster(m);
    else if (m.cmd === 'gone') drop(m.id);
    else if (m.cmd === 'rig') onRigEvent(m);
    else if (m.cmd === 'rec'){ recOn = m.on; $('bRec').classList.toggle('on', recOn); $('bRec').textContent = recOn ? '■ stop' : '● rec'; toast(recOn ? 'recording points on the hub (gallery/takes)' : 'take saved on the hub (gallery/takes)'); } };
  ws.onclose = () => { connected = false; refresh(); setTimeout(connect, 1500); };
}
function onRoster(m){
  rigs.clear(); for (const r of m.rigs) rigs.set(r.id, r);
  const ids = new Set(m.dancers.map(d => d.id));
  for (const d of [...dancers.values()]) if (!d.ghost && !ids.has(d.id)) drop(d.id);
  for (const r of m.dancers){ const d = dancers.get(r.id) || add(r.id); d.ghost = false; d.name = r.name; if ((r.rig || r.id) !== d.rigId) d.setRig(r.rig || r.id); }
  recOn = m.rec; $('bRec').classList.toggle('on', recOn); $('bRec').textContent = recOn ? '■ stop' : '● rec'; syncGhosts(); renderGallery(); }
function onFrame(f){
  let d = dancers.get(f.id); if (!d) d = add(f.id); else if (d.ghost){ d.ghost = false; layout(); }
  d.name = f.name; d.seen = performance.now(); const rid = f.rig || f.id; if (rid !== d.rigId) d.setRig(rid);
  if (f.p){ const p = f.p, pts = new Array(33).fill(null); for (let i = 0; i < 33 && i * 3 + 2 < p.length; i++) if (p[i * 3] !== ABSENT) pts[i] = [p[i * 3] / 1000, p[i * 3 + 1] / 1000, p[i * 3 + 2] / 1000]; d.pts = pts; d.t = d.seen; } }
function onRigEvent(m){                                           // someone saved / removed an avatar
  if (m.rev) rigs.set(m.id, m); else rigs.delete(m.id); fileCache.delete(m.id);
  for (const d of dancers.values()) if (d.rigId === m.id && m.id !== me().id) d.setRig(m.id);
  syncGhosts(); renderGallery(); }
function refresh(){
  const live = [...dancers.values()].filter(d => d.live).length, here = [...dancers.values()].filter(d => !d.ghost).length, ghosts = dancers.size - here;
  $('count').textContent = !connected ? 'connecting to the hub…' : `${live} moving · ${here} on the floor${ghosts ? ` · ${ghosts} saved` : ''}`; $('brand').classList.toggle('ok', connected && here > 0);
  $('empty').hidden = !(connected && here === 0); }
setInterval(refresh, 500);

/* ------------------------------------------------------------ legend */
for (const [k, l, c] of [['joints', 'joints', 'var(--mag)'], ['names', 'name tags', 'var(--cyan)'], ['saved', 'saved avatars (idle)', 'var(--vio)']]){
  const t = document.createElement('div'); t.className = 'tg' + (layers[k] ? '' : ' off'); t.style.setProperty('--c', c); t.innerHTML = `<i></i>${l}`;
  t.onclick = () => { layers[k] = !layers[k]; t.classList.toggle('off', !layers[k]); if (k === 'saved'){ syncGhosts(); layout(); } }; $('legend').append(t); }

/* ------------------------------------------------------------ drawer: gallery + avatar editor */
const drawer = $('drawer'); let viewFile = null, viewId = null;
const setDrawer = (open, title) => { drawer.classList.toggle('open', open); shift = open && innerWidth > 800 ? 200 : 0; fit(); if (title) $('dtitle').innerHTML = title + '<span>.</span>'; };
const say = (t, cls = '') => { const m = $('msg'); m.textContent = t; m.className = cls; };
function renderGallery(){
  const g = $('grid'); g.innerHTML = ''; const meId = me().id;
  const list = [...rigs.values()].sort((a, b) => (b.id === meId) - (a.id === meId) || (dancers.get(b.id)?.live ? 1 : 0) - (dancers.get(a.id)?.live ? 1 : 0) || b.saved.localeCompare(a.saved));
  for (const r of list){ const c = document.createElement('div'); c.className = 'card'; const live = dancers.get(r.id)?.live;
    c.innerHTML = `<div class="th" style="background-image:url(/gallery/img/${r.id}?r=${r.rev})"></div><b></b><span class="${r.id === meId ? 'you' : live ? 'live' : ''}">${r.id === meId ? 'you' : live ? 'dancing now' : 'saved'}</span>`;
    c.querySelector('b').textContent = r.name; c.onclick = () => { const d = dancers.get(r.id); if (d) focus(d); openAvatar(r.id, r.name); }; g.append(c); }
  if (!list.length) g.innerHTML = '<div class="note">No avatars saved yet. Open <b>my avatar</b>, draw one and save it.</div>';
  $('galN').textContent = `(${rigs.size})`; }
async function openAvatar(id, name){
  const mine = id === me().id; $('gal').hidden = true; $('ed').hidden = false; $('mine').hidden = !mine; $('theirs').hidden = mine; setDrawer(true, mine ? 'My avatar' : 'Avatar'); say('');
  const nm = $('nameIn'); nm.disabled = !mine; nm.value = mine ? me().name : (name || ''); $('whoTag').textContent = mine ? 'you' : '';
  $('bSave').hidden = $('bLoad').hidden = $('bDel').hidden = !mine; $('bWear').hidden = mine && !(me().rig && me().rig !== id) ; $('bWear').textContent = mine ? 'wear my own again' : 'wear this avatar'; $('bDel').disabled = !rigs.has(id);
  viewId = id; viewFile = null;
  if (mine){ say(rigs.has(id) ? `saved in the gallery (version ${rigs.get(id).rev}); changes here show on the floor at once, but others only see them after you save` : 'not saved yet: others see a sample figure until you save', rigs.has(id) ? '' : ''); }
  else { try { viewFile = await rigFile(id); await viewRig.fromFile(viewFile, true); say(`${name || 'this dancer'}'s avatar. Only they can change it; you can wear it or download it.`); }
    catch (e) { viewRig.paintSample(Math.round(hash01(id) * 360)); viewRig.changed(false); say(`${name || 'this dancer'} has not saved an avatar yet (a sample figure is shown).`); } } }
const openGallery = () => { $('gal').hidden = false; $('ed').hidden = true; setDrawer(true, 'Gallery'); renderGallery(); };
const closeDrawer = () => { setDrawer(false); if (!autoFrame) { autoFrame = true; frameAll(); } };
$('bGal').onclick = () => drawer.classList.contains('open') && !$('gal').hidden ? closeDrawer() : openGallery();
$('bMe').onclick = () => { const d = dancers.get(me().id); if (d) focus(d); openAvatar(me().id); };
$('bAll').onclick = () => { autoFrame = true; frameAll(); };
$('dclose').onclick = closeDrawer;
addEventListener('keydown', e => { if (e.key === 'Escape' && drawer.classList.contains('open') && document.activeElement.tagName !== 'INPUT') closeDrawer(); });
$('bRec').onclick = () => sock && sock.readyState === 1 && sock.send(JSON.stringify({cmd: 'rec', on: !recOn}));
$('nameIn').oninput = e => { setMe({name: e.target.value.trim().slice(0, 24)}); };

// the editor: the same drawing + rig tools as the Pixelizer, on your own Rig (shared with the Pixelizer through localStorage)
const tools = {tool: 'pen', color: '#2de2ff', size: 14};
const sheet = new RigCanvas($('sheet'), myRig, {mode: 'draw', tools, guide: true, parts: 'auto', bones: true});
const viewRig = new Rig({sync: false}); new RigCanvas($('peek'), viewRig, {mode: 'draw', guide: false, parts: false, bones: false});
const setMode = m => { sheet.setMode(m); $('mDraw').classList.toggle('on', m === 'draw'); $('mRig').classList.toggle('on', m === 'rig'); for (const id of ['drawTools', 'pal']) $(id).style.opacity = m === 'draw' ? 1 : .35; };
$('mDraw').onclick = () => setMode('draw'); $('mRig').onclick = () => setMode('rig');
for (const c of PALETTE){ const d = document.createElement('div'); d.className = 'sw' + (c === tools.color ? ' on' : ''); d.style.background = c; d.onclick = () => { tools.color = c; [...$('pal').children].forEach(x => x.classList.toggle('on', x === d)); setMode('draw'); }; $('pal').append(d); }
const setTool = t => { tools.tool = t; for (const [id, k] of [['bPen', 'pen'], ['bFill', 'fill'], ['bErase', 'erase']]) $(id).classList.toggle('on', k === t); setMode('draw'); };
$('bPen').onclick = () => setTool('pen'); $('bFill').onclick = () => setTool('fill'); $('bErase').onclick = () => setTool('erase'); $('size').oninput = e => tools.size = +e.target.value;
$('bUndo').onclick = () => myRig.undo(); $('bClear').onclick = () => myRig.clear(); $('bSample').onclick = () => myRig.sample();

$('bDown').onclick = () => { const mine = viewId === me().id; downloadRig(mine ? myRig.toFile({id: me().id, name: me().name || 'dancer'}) : viewFile || viewRig.toFile({id: viewId, name: $('nameIn').value}), mine ? me().name : $('nameIn').value); };
$('bLoad').onclick = () => $('file').click();
$('file').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try { if (f.type.startsWith('image/')) await myRig.loadImage(f); else await myRig.fromFile(JSON.parse(await f.text())); say(`loaded ${f.name}: save it to put it in the gallery`, 'ok'); } catch (err) { say(String(err.message || err), 'bad'); } };
$('bSave').onclick = async () => {
  const who = me(); if (!who.name){ say('type your name above first: it is your name tag', 'bad'); $('nameIn').focus(); return; }
  say('saving…'); try { const rev = await saveAvatar(myRig); say(`saved (version ${rev}): everyone sees it now`, 'ok'); toast('saved to the gallery'); $('bDel').disabled = false; } catch (err) { say('could not save: ' + (err.message || err), 'bad'); } };
$('bWear').onclick = () => { const mine = viewId === me().id; setMe({rig: mine ? null : viewId}); say(mine ? 'your tracker wears your own avatar again' : `your tracker now wears ${$('nameIn').value || 'this'}'s avatar`, 'ok'); $('bWear').hidden = mine; };
$('bDel').onclick = async () => { if (!confirm('Remove your avatar from the gallery? (your drawing stays in this browser)')) return; const r = await api('/rig/' + me().id, {method: 'DELETE', headers: {'X-Key': me().key}}); say(r.ok ? 'removed from the gallery' : 'could not remove it', r.ok ? 'ok' : 'bad'); $('bDel').disabled = r.ok; };

/* ------------------------------------------------------------ go */
function loop(){
  requestAnimationFrame(loop); const now = performance.now();
  if (tween){ const k = Math.min(1, (now - tween.t0) / tween.ms), e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2; cam.position.lerpVectors(tween.fp, tween.tp, e); ctl.target.lerpVectors(tween.ft, tween.tt, e); if (k >= 1) tween = null; }
  const c = cam.position; for (const d of dancers.values()) d.update(now, c.x, c.z);
  ctl.update(); renderer.render(scene, cam); }
setFloor(0); frameAll(0); connect(); loop();
window.__dance = {dancers, rigs, cam, ctl, scene, frameAll, focus, openAvatar, layers, myRig, get autoFrame(){ return autoFrame; }};
