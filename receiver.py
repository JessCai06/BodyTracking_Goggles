"""MeCap receiver / bridge.

Browsers cannot send UDP, so this small program sits on your laptop and does two jobs:

  1. serves index.html (+ any files next to it) to your phone and to your laptop:
        http://localhost:8080          (laptop; camera works on localhost)
        https://<laptop-ip>:8443       (phone; phones only allow the camera over https)
  2. runs the AUTOMATIC BALL CALIBRATION (OpenCV, see ballfind.py): the page streams small JPEG frames to /cal
     and gets back the two ball circles, so nothing has to be clicked or dragged;
  3. accepts the page's WebSocket and forwards every OSC packet it receives, unchanged, as one UDP
     datagram to the OSC target (default 127.0.0.1:9527, the TrackOSC / Processing default);
  4. is the DANCE FLOOR hub (gallery.py): every tracker page sends its dancer's points (no video), the floor page
     dance.html shows everyone at once, and avatars are saved as small files in gallery/.
     Several laptops: run one receiver normally (the hub) and start the others with  --hub http://<hub-ip>:8080

    pip install aiohttp cryptography opencv-python-headless numpy
    python receiver.py [--osc-host 127.0.0.1] [--osc-port 9527] [--http 8080] [--https 8443]

The OSC target can also be changed from the page; the page sends it when it connects.
"""
import argparse
import asyncio
import datetime
import ipaddress
import json
import socket
import ssl
import struct
import time
from collections import Counter, deque
from pathlib import Path

from aiohttp import WSMsgType, web

from gallery import Gallery

HERE = Path(__file__).resolve().parent


def lan_ips():
    ips = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    return sorted(ip for ip in ips if not ip.startswith("127."))


def make_cert(ips):
    """Self-signed certificate valid for localhost and this machine's LAN addresses."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    d = HERE / ".certs"
    d.mkdir(exist_ok=True)
    crt, key = d / "cert.pem", d / "key.pem"
    want = {"localhost", "127.0.0.1", *ips}
    meta = d / "hosts.json"
    if crt.exists() and key.exists() and meta.exists() and set(json.loads(meta.read_text())) >= want:
        return crt, key
    k = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "mecap-local")])
    san = [x509.DNSName("localhost")] + [x509.IPAddress(ipaddress.ip_address(i)) for i in sorted(want - {"localhost"})]
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(k.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=365))
            .add_extension(x509.SubjectAlternativeName(san), critical=False)
            .sign(k, hashes.SHA256()))
    crt.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key.write_bytes(k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL,
                                    serialization.NoEncryption()))
    meta.write_text(json.dumps(sorted(want)))
    return crt, key


def parse_poses3d(packet):
    """Decode /poses3d/arr into {n, j:[[x,y,z]|None]*17} (metres; x right, y up, z toward the wearer). None if not that message."""
    if not packet.startswith(b"/poses3d/arr"):
        return None
    aL = (packet.find(b"\0") + 4) & ~3
    tend = packet.find(b"\0", aL)
    tags = packet[aL + 1:tend].decode("ascii", "replace")
    o = (tend + 4) & ~3
    vals = []
    try:
        for t in tags:
            if t == "i":
                vals.append(struct.unpack_from(">i", packet, o)[0])
            else:
                vals.append(struct.unpack_from(">f", packet, o)[0])
            o += 4
    except struct.error:
        return None
    n_int = tags.count("i")
    if n_int < 3 or vals[2] != 1:
        return {"n": 0, "j": []}
    f = vals[n_int:]
    j = []
    for i in range(17):
        x, y, z = f[2 + 5 * i: 5 + 5 * i]
        j.append(None if x == 0 and y == 0 and z == 0 else [round(x, 4), round(y, 4), round(z, 4)])
    return {"n": sum(q is not None for q in j), "j": j}


def osc_address(packet):
    """Address of the first message in an OSC packet (for the console summary)."""
    if packet.startswith(b"#bundle"):
        return "#bundle"
    end = packet.find(b"\0")
    return packet[:end].decode("ascii", "replace") if end > 0 else "?"


class Bridge:
    def __init__(self, host, port):
        self.target = (host, port)
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.counts = Counter()
        self.bytes = 0
        self.clients = 0
        self.viewers = set()
        self.logbuf = deque(maxlen=300)   # recent console lines, shown in the Pixelizer page's log box
        self.view_frames = 0
        self.gallery = None

    def log(self, msg):
        """Print to the console and send the line to every viewer page (pixelizer.html shows it)."""
        print(msg)
        line = f"{datetime.datetime.now():%H:%M:%S}  {msg}"
        self.logbuf.append(line)
        data = json.dumps({"cmd": "log", "line": line})
        for v in list(self.viewers):
            asyncio.ensure_future(v.send_str(data))

    def send(self, packet):
        if len(packet) > 65000:
            self.counts["(dropped: >65000 bytes)"] += 1
            return
        self.sock.sendto(packet, self.target)
        self.counts[osc_address(packet)] += 1
        self.bytes += len(packet)

    async def ws(self, request):
        ws = web.WebSocketResponse(max_msg_size=8 * 1024 * 1024, heartbeat=15)
        await ws.prepare(request)
        self.clients += 1
        self.log(f"[ws] tracker page connected from {request.remote}")
        await ws.send_json({"type": "hello", "osc": list(self.target)})
        async for msg in ws:
            if msg.type == WSMsgType.BINARY:
                self.send(msg.data)
            elif msg.type == WSMsgType.TEXT:
                try:
                    m = json.loads(msg.data)
                except ValueError:
                    continue
                if m.get("cmd") == "view":
                    self.view_frames += 1
                    for v in list(self.viewers):
                        asyncio.ensure_future(v.send_str(msg.data))
                elif m.get("cmd") == "dance" and self.gallery:
                    await self.gallery.ingest(m)
                elif m.get("cmd") == "osc":
                    self.target = (str(m["host"]), int(m["port"]))
                    self.log(f"[osc] target is now {self.target[0]}:{self.target[1]}")
                    await ws.send_json({"type": "hello", "osc": list(self.target)})
        self.clients -= 1
        self.log("[ws] tracker page disconnected")
        return ws

    async def view(self, request):
        """3D viewer sockets (view3d.html): receive every /poses3d/arr frame as JSON."""
        ws = web.WebSocketResponse(heartbeat=15)
        await ws.prepare(request)
        await ws.send_str(json.dumps({"cmd": "log", "lines": list(self.logbuf)}))
        self.viewers.add(ws)
        self.log(f"[view] viewer connected from {request.remote}")
        try:
            async for _ in ws:
                pass
        finally:
            self.viewers.discard(ws)
            self.log("[view] viewer disconnected")
        return ws

    async def cal(self, request):
        """Automatic ball finding: binary JPEG in -> JSON circles out. Text 'reset' clears the tracker."""
        ws = web.WebSocketResponse(max_msg_size=4 * 1024 * 1024, heartbeat=15)
        await ws.prepare(request)
        try:
            import cv2
            import numpy as np
            from ballfind import BallTracker
        except ImportError as e:
            await ws.send_json({"type": "cal", "ok": False, "state": "error",
                                "error": f"{e}. Run: pip install opencv-python-headless numpy"})
            await ws.close()
            return ws
        tracker = BallTracker()
        loop = asyncio.get_running_loop()
        self.log(f"[cal] auto-calibration connected from {request.remote}")
        async for msg in ws:
            if msg.type == WSMsgType.BINARY:
                img = cv2.imdecode(np.frombuffer(msg.data, np.uint8), cv2.IMREAD_COLOR)
                if img is None:
                    continue
                res = await loop.run_in_executor(None, tracker.update, img)
                await ws.send_json({"type": "cal", **res})
            elif msg.type == WSMsgType.TEXT and msg.data == "reset":
                tracker.reset()
        return ws

    async def report(self):
        while True:
            await asyncio.sleep(2)
            if self.counts or self.view_frames:
                total = sum(self.counts.values())
                per = ", ".join(f"{a} x{n // 2}/s" if n >= 2 else a for a, n in sorted(self.counts.items()))
                self.log(f"[osc] -> {self.target[0]}:{self.target[1]}  {total / 2:.0f} packets/s, "
                         f"{self.bytes / 2048:.1f} KB/s   {per}   skeleton frames {self.view_frames / 2:.0f}/s")
                self.counts.clear()
                self.bytes = 0
                self.view_frames = 0


async def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--osc-host", default="127.0.0.1")
    ap.add_argument("--osc-port", type=int, default=9527)
    ap.add_argument("--http", type=int, default=8080)
    ap.add_argument("--https", type=int, default=8443)
    ap.add_argument("--no-https", action="store_true")
    ap.add_argument("--hub", help="dance floor hub to join, e.g. http://192.168.1.20:8080 (default: this receiver is the hub)")
    a = ap.parse_args()

    bridge = Bridge(a.osc_host, a.osc_port)
    app = web.Application(client_max_size=1024 ** 3)
    app.router.add_get("/ws", bridge.ws)
    app.router.add_get("/cal", bridge.cal)
    app.router.add_get("/view", bridge.view)
    bridge.gallery = gallery = Gallery(HERE / "gallery", bridge.log, hub=a.hub)
    gallery.routes(app)

    async def upload(request):
        """Raw camera clips recorded on the phone (page's 'Rec raw' button) -> captures/ next to this file."""
        ext = "mp4" if request.query.get("ext") == "mp4" else "webm"
        d = HERE / "captures"
        d.mkdir(exist_ok=True)
        f = d / f"phone-{datetime.datetime.now():%Y%m%d-%H%M%S}.{ext}"
        f.write_bytes(await request.read())
        bridge.log(f"[rec] saved {f.name} ({f.stat().st_size / 1e6:.1f} MB)")
        return web.Response(text=f.name)

    async def index(_):
        return web.FileResponse(HERE / "index.html", headers={"Cache-Control": "no-store"})

    async def files(request):
        # Only media/web files next to index.html; never dot-folders (.certs holds the private key).
        rel = Path(request.match_info["name"])
        target = (HERE / rel).resolve()
        ok = (target.is_file() and HERE in target.parents and not any(p.startswith(".") for p in rel.parts) and rel.parts[0] != "gallery"
              and target.suffix.lower() in {".html", ".mp4", ".webm", ".mov", ".js", ".json", ".css", ".png", ".jpg"})
        if not ok:
            raise web.HTTPNotFound()
        return web.FileResponse(target)

    app.router.add_post("/upload", upload)
    app.router.add_get("/", index)
    app.router.add_get("/{name:.+}", files)
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "0.0.0.0", a.http).start()
    ips = lan_ips()
    print(f"laptop:  http://localhost:{a.http}")
    print(f"3D view: http://localhost:{a.http}/view3d.html")
    print(f"Pixelizer (puppet display): http://localhost:{a.http}/pixelizer.html")
    print(f"Dance floor: http://localhost:{a.http}/dance.html" + (f"   (sending this dancer to the hub {a.hub})" if a.hub else "   (this receiver is the hub)"))
    bridge.log(f"receiver started · OSC out udp {a.osc_host}:{a.osc_port}")
    if not a.no_https:
        crt, key = make_cert(ips)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(crt, key)
        await web.TCPSite(runner, "0.0.0.0", a.https, ssl_context=ctx).start()
        for ip in ips:
            print(f"phone:   https://{ip}:{a.https}   (accept the certificate warning once)")
    print(f"OSC out: udp {a.osc_host}:{a.osc_port}   (change it on the page if needed)\nCtrl+C to stop.")
    asyncio.create_task(bridge.report())
    gallery.start()
    await asyncio.Event().wait()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
