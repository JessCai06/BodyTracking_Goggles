// Who you are on the dance floor: a random id + secret key made once per browser, your display name, and which avatar you wear.
// Shared by the tracker (index.html), the Pixelizer and the dance floor, so they all agree (same address = same localStorage).
//   id   - public; your dancer's name tag and your saved avatar are filed under it
//   key  - secret; the server only lets whoever has it change that avatar
//   name - shown on your name tag
//   rig  - id of the avatar you wear (null = your own)
const KEY = 'mecap.me';
const rand = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => (b % 36).toString(36)).join('');
export function me(){
  let m = null; try { m = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) {}
  if (!m || !/^[a-z0-9]{6,32}$/.test(m.id || '') || !m.key){ m = {id: rand(10), key: rand(24), name: '', rig: null}; try { localStorage.setItem(KEY, JSON.stringify(m)); } catch (e) {} }
  return m;
}
export function setMe(patch){ const m = {...me(), ...patch}; try { localStorage.setItem(KEY, JSON.stringify(m)); } catch (e) {} return m; }

// Avatar files (the hub's gallery, reached through this page's own receiver): save yours / download any rig as a .mecap-rig.json file.
export async function saveAvatar(rig){
  const who = me(), r = await fetch('/gallery/rig/' + who.id, {method: 'PUT', headers: {'X-Key': who.key, 'Content-Type': 'application/json'}, body: JSON.stringify(rig.toFile({id: who.id, name: who.name || 'dancer'}))});
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.status); return j.rev;
}
export function downloadRig(o, name){
  const a = Object.assign(document.createElement('a'), {href: URL.createObjectURL(new Blob([JSON.stringify(o)], {type: 'application/json'})), download: `${(name || 'avatar').replace(/[^\w-]+/g, '_')}.mecap-rig.json`});
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
