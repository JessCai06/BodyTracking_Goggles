"""MeCap gallery + dance floor hub (used by receiver.py).

  * Live dancers.  A tracker page sends a small `dance` message ~20x/s: who (id, name, avatar) and the skeleton as plain
    numbers (33 points in millimetres, the two ball centres).  No video ever leaves the phone for this.  The hub keeps a
    roster and relays every frame to the dance floor pages (/floor), so everyone is rendered at the same time.
  * Gallery.  Each dancer can save their avatar (drawing + joints) as one small file, gallery/rigs/<id>.json
    (format 'mecap-rig', see puppet.js Rig.toFile).  Only the browser that made it (secret key) can change or delete it.
  * Takes.  The floor page can record all dancers' point streams to gallery/takes/<time>.jsonl (one frame per line).

One receiver = one live person on its own laptop.  To put several receivers on the same floor, start one of them as the
hub (the default) and give the others  --hub http://<hub-ip>:8080 : they forward their dancer's points to it and pass
avatar saves through, so every page only ever talks to its own receiver.
"""
import asyncio
import base64
import datetime
import hashlib
import json
import math
import re
import time
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, WSMsgType, web

ID_RE = re.compile(r"^[a-z0-9]{6,32}$")
JOINTS = ("headTop", "neck", "shR", "shL", "elR", "elL", "wrR", "wrL", "hipR", "hipL", "knR", "knL", "anR", "anL")
MAX_RIG = 3 * 1024 * 1024          # one avatar file
IDLE_GONE = 20.0                   # seconds without a frame before a dancer leaves the floor
MIN_GAP = 0.03                     # relay at most ~33 frames/s per dancer
MISSING = -32768                   # x of a point that was not tracked


def is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


class Gallery:
    def __init__(self, root, log, hub=None):
        self.root = Path(root)
        (self.root / "rigs").mkdir(parents=True, exist_ok=True)
        (self.root / "takes").mkdir(parents=True, exist_ok=True)
        self.log = log
        self.hub = hub.rstrip("/") if hub else None       # satellite: forward to this hub
        self.floors = {}                                  # ws -> frames in flight
        self.dancers = {}                                 # id -> {name, rig, last, sent}
        self.rigs = {}                                    # id -> {id, name, rev, saved}
        self.rec = None
        self.rec_t0 = 0.0
        self.up = asyncio.Queue(maxsize=200)
        self.frames = 0
        for f in sorted((self.root / "rigs").glob("*.json")):
            try:
                o = json.loads(f.read_text(encoding="utf-8"))
                self.rigs[f.stem] = {"id": f.stem, "name": o.get("name", ""), "rev": o.get("rev", 1), "saved": o.get("saved", "")}
            except (OSError, ValueError):
                pass

    # ------------------------------------------------------------------ live dancers
    @staticmethod
    def clean_frame(m):
        """A trusted copy of a `dance` message, or None."""
        i = m.get("id")
        if not isinstance(i, str) or not ID_RE.match(i):
            return None
        rig = m.get("rig")
        p = m.get("p")
        if p is not None:
            if not (isinstance(p, list) and len(p) <= 99 and all(is_num(v) for v in p)):
                return None
            p = [int(v) for v in p]
        c = m.get("c")
        if c is not None:
            c = [int(v) for v in c] if isinstance(c, list) and len(c) == 6 and all(is_num(v) for v in c) else None
        return {"cmd": "dance", "id": i, "name": str(m.get("name") or "")[:24].strip(), "rig": rig if isinstance(rig, str) and ID_RE.match(rig) else None,
                "p": p, "c": c, "b": int(m["b"]) if is_num(m.get("b")) else 80}

    async def ingest(self, m, forward=True):
        f = self.clean_frame(m)
        if not f:
            return
        now = time.monotonic()
        d = self.dancers.get(f["id"])
        if d is None:
            d = self.dancers[f["id"]] = {"sent": 0.0}
            self.log(f"[dance] {f['name'] or f['id']} joined the floor ({len(self.dancers)} dancing)")
        elif d.get("name") != f["name"]:
            self.log(f"[dance] {d.get('name') or f['id']} is now {f['name'] or f['id']}")
        d.update(name=f["name"], rig=f["rig"], last=now)
        if f["p"] is not None and now - d["sent"] < MIN_GAP:
            return
        d["sent"] = now
        self.frames += 1
        text = json.dumps(f, separators=(",", ":"))
        self.broadcast(text)
        if self.rec:
            self.rec.write(f'{{"t":{int((now - self.rec_t0) * 1000)},"f":{text}}}\n')
        if forward and self.hub:
            try:
                self.up.put_nowait(text)
            except asyncio.QueueFull:
                self.up.get_nowait()
                self.up.put_nowait(text)

    def broadcast(self, text):
        for ws in list(self.floors):
            if ws.closed:
                self.floors.pop(ws, None)
            elif self.floors[ws] < 30:                    # a slow viewer skips frames instead of lagging everyone
                asyncio.ensure_future(self._send(ws, text))

    async def _send(self, ws, text):
        self.floors[ws] = self.floors.get(ws, 0) + 1
        try:
            await ws.send_str(text)
        except Exception:
            self.floors.pop(ws, None)
        else:
            if ws in self.floors:
                self.floors[ws] -= 1

    async def reaper(self):
        while True:
            await asyncio.sleep(2)
            now = time.monotonic()
            for i, d in list(self.dancers.items()):
                if now - d["last"] > IDLE_GONE:
                    del self.dancers[i]
                    self.log(f"[dance] {d.get('name') or i} left the floor ({len(self.dancers)} dancing)")
                    self.broadcast(json.dumps({"cmd": "gone", "id": i}))

    def roster(self):
        return {"cmd": "roster", "dancers": [{"id": i, "name": d.get("name", ""), "rig": d.get("rig")} for i, d in self.dancers.items()],
                "rigs": list(self.rigs.values()), "rec": bool(self.rec)}

    # ------------------------------------------------------------------ websockets
    async def floor(self, request):
        """Dance floor page: roster, then every dancer's frames."""
        ws = web.WebSocketResponse(heartbeat=15)
        await ws.prepare(request)
        await ws.send_str(json.dumps(self.roster()))
        self.floors[ws] = 0
        self.log(f"[dance] floor page connected from {request.remote} ({len(self.floors)} viewing)")
        try:
            async for msg in ws:
                if msg.type == WSMsgType.TEXT:
                    try:
                        m = json.loads(msg.data)
                    except ValueError:
                        continue
                    if m.get("cmd") == "rec":
                        self.set_rec(bool(m.get("on")))
        finally:
            self.floors.pop(ws, None)
        return ws

    async def dance(self, request):
        """Another receiver (started with --hub) sending its dancer's frames."""
        ws = web.WebSocketResponse(max_msg_size=64 * 1024, heartbeat=15)
        await ws.prepare(request)
        self.log(f"[dance] receiver connected from {request.remote}")
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                try:
                    m = json.loads(msg.data)
                except ValueError:
                    continue
                if m.get("cmd") == "dance":
                    await self.ingest(m, forward=False)
        return ws

    async def uplink(self):
        """Satellite receiver: keep a socket to the hub and push this dancer's frames."""
        url = self.hub.replace("https://", "wss://").replace("http://", "ws://") + "/dance"
        warned = False
        while True:
            try:
                async with ClientSession() as s, s.ws_connect(url, ssl=False, heartbeat=15) as ws:
                    self.log(f"[dance] sending points to the hub {self.hub}")
                    warned = False
                    while True:
                        await ws.send_str(await self.up.get())
            except Exception as e:
                if not warned:
                    self.log(f"[dance] hub {self.hub} not reachable ({type(e).__name__}); retrying")
                    warned = True
                await asyncio.sleep(3)

    def set_rec(self, on):
        if on and not self.rec:
            f = self.root / "takes" / f"{datetime.datetime.now():%Y%m%d-%H%M%S}.jsonl"
            self.rec = f.open("w", encoding="utf-8", buffering=1)
            self.rec_t0 = time.monotonic()
            self.rec.write(json.dumps({"format": "mecap-take", "v": 1, "note": "one frame per line: t = ms since start, f = dance frame "
                                       "(p = 33 points x,y,z in mm, x = -32768 when not tracked; c = the two ball centres in mm)"}) + "\n")
            self.log(f"[dance] recording points to takes/{f.name}")
        elif not on and self.rec:
            name = Path(self.rec.name).name
            self.rec.close()
            self.rec = None
            self.log(f"[dance] saved takes/{name}")
        self.broadcast(json.dumps({"cmd": "rec", "on": bool(self.rec)}))

    # ------------------------------------------------------------------ avatar files
    def rig_path(self, i):
        return self.root / "rigs" / f"{i}.json"

    async def rigs_list(self, request):
        return web.json_response(sorted(self.rigs.values(), key=lambda r: r["saved"], reverse=True))

    async def rig_get(self, request):
        i = request.match_info["id"]
        if not ID_RE.match(i) or not self.rig_path(i).is_file():
            raise web.HTTPNotFound()
        o = json.loads(self.rig_path(i).read_text(encoding="utf-8"))
        o.pop("_k", None)
        return web.json_response(o)

    async def rig_img(self, request):
        """The drawing alone as a PNG (gallery thumbnails). The URL carries ?r=<rev>, so browsers may cache it for good."""
        i = request.match_info["id"]
        if not ID_RE.match(i) or not self.rig_path(i).is_file():
            raise web.HTTPNotFound()
        img = json.loads(self.rig_path(i).read_text(encoding="utf-8"))["img"]
        return web.Response(body=base64.b64decode(img[22:]), content_type="image/png", headers={"Cache-Control": "public, max-age=31536000, immutable"})

    async def rig_put(self, request):
        i = request.match_info["id"]
        key = request.headers.get("X-Key", "")
        if not ID_RE.match(i) or len(key) < 16:
            return web.json_response({"ok": False, "error": "bad id or key"}, status=400)
        try:
            raw = await request.read()
            if len(raw) > MAX_RIG:
                return web.json_response({"ok": False, "error": "file too big"}, status=413)
            o = json.loads(raw)
            J = o["J"]
            out = {}
            for k in JOINTS:
                v = J[k]
                if not (isinstance(v, list) and len(v) == 2 and all(is_num(x) for x in v)):
                    raise ValueError(f"joint {k}")
                out[k] = [round(min(512, max(0, v[0])), 1), round(min(512, max(0, v[1])), 1)]
            img = o["img"]
            if not (isinstance(img, str) and img.startswith("data:image/png;base64,") and base64.b64decode(img[22:], validate=True)[:4] == b"\x89PNG"):
                raise ValueError("img must be a PNG data URL")
        except (ValueError, KeyError, TypeError) as e:
            return web.json_response({"ok": False, "error": f"not a MeCap rig file ({e})"}, status=400)
        kh = hashlib.sha256(key.encode()).hexdigest()
        old = None
        if self.rig_path(i).is_file():
            old = json.loads(self.rig_path(i).read_text(encoding="utf-8"))
            if old.get("_k") != kh:
                return web.json_response({"ok": False, "error": "this avatar belongs to someone else"}, status=403)
        name = str(o.get("name") or "").strip()[:24] or "dancer"
        rev = (old or {}).get("rev", 0) + 1
        saved = datetime.datetime.now().isoformat(timespec="seconds")
        self.rig_path(i).write_text(json.dumps({"format": "mecap-rig", "v": 1, "id": i, "name": name, "rev": rev, "saved": saved, "J": out, "img": img, "_k": kh}),
                                    encoding="utf-8")
        self.rigs[i] = {"id": i, "name": name, "rev": rev, "saved": saved}
        self.log(f"[gallery] saved avatar '{name}' ({len(raw) / 1024:.0f} KB, rev {rev})")
        self.broadcast(json.dumps({"cmd": "rig", **self.rigs[i]}))
        return web.json_response({"ok": True, "rev": rev})

    async def rig_del(self, request):
        i = request.match_info["id"]
        key = request.headers.get("X-Key", "")
        if not ID_RE.match(i) or not self.rig_path(i).is_file():
            raise web.HTTPNotFound()
        if json.loads(self.rig_path(i).read_text(encoding="utf-8")).get("_k") != hashlib.sha256(key.encode()).hexdigest():
            return web.json_response({"ok": False, "error": "this avatar belongs to someone else"}, status=403)
        self.rig_path(i).unlink()
        name = self.rigs.pop(i, {}).get("name", i)
        self.log(f"[gallery] removed avatar '{name}'")
        self.broadcast(json.dumps({"cmd": "rig", "id": i, "rev": 0}))
        return web.json_response({"ok": True})

    async def proxy(self, request):
        """Satellite receiver: pass gallery requests through to the hub."""
        hdr = {k: v for k, v in request.headers.items() if k.lower() in ("x-key", "content-type")}
        try:
            async with ClientSession(timeout=ClientTimeout(total=20)) as s, s.request(request.method, self.hub + request.path_qs, data=await request.read(), headers=hdr, ssl=False) as r:
                return web.Response(status=r.status, body=await r.read(), content_type=r.content_type)
        except Exception as e:
            return web.json_response({"ok": False, "error": f"hub unreachable ({type(e).__name__})"}, status=502)

    def routes(self, app):
        app.router.add_get("/floor", self.floor)
        app.router.add_get("/dance", self.dance)
        if self.hub:
            app.router.add_route("*", "/gallery/{tail:.*}", self.proxy)
        else:
            app.router.add_get("/gallery/rigs", self.rigs_list)
            app.router.add_get("/gallery/img/{id}", self.rig_img)
            app.router.add_get("/gallery/rig/{id}", self.rig_get)
            app.router.add_put("/gallery/rig/{id}", self.rig_put)
            app.router.add_delete("/gallery/rig/{id}", self.rig_del)

    def start(self):
        asyncio.create_task(self.reaper())
        if self.hub:
            asyncio.create_task(self.uplink())
