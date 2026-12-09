'use strict';
/*
 * Passaparola canlı oyun sunucusu.
 *
 * Tek işi var: index.html'i sunmak ve /ws ucunda PIN odalarını tutmak.
 * Oyun mantığı (sorular, puanlar, sıralama) sunucunun (host) tarayıcısında çalışır;
 * bu program yalnızca odadaki kişilerin "durum"unu birbirine iletir.
 *
 *  - Odayı kuran kişi o odanın sunucusudur (host); başka kimse sunucu rolü alamaz.
 *  - Sunucunun durumu odadaki herkese gider.
 *  - Bir oyuncunun durumu yalnızca sunucuya (ve kendisine) gider; oyuncular birbirinin cevabını görmez.
 *  - Bağlantısı kopan kişi GRACE_MS içinde geri dönerse aynı kimlikle devam eder.
 *  - Hiçbir şey diske yazılmaz; sunucu yeniden başlarsa açık oyunlar biter.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const GRACE_MS = 30000;            // kopan kişinin yeri bu kadar süre tutulur
const ROOM_TTL_MS = 6 * 3600e3;    // bir oda en çok bu kadar yaşar
const MAX_ROOMS = 300;
const MAX_PEERS = 80;              // oda başına (sunucu dahil)
const MAX_CONNS = 4000;
const MAX_HOST_BYTES = 24 * 1024;  // sunucunun durumu (soru + sıralama)
const MAX_PLAYER_BYTES = 600;      // oyuncunun durumu (ad + cevap)
const RATE_MAX = 60, RATE_WINDOW_MS = 10000;
const ROOM_RE = /^pp-\d{6}$/;

/* ---------- sayfa ---------- */
const PAGE = fs.readFileSync(path.join(__dirname, 'index.html'));
const PAGE_ETAG = '"' + crypto.createHash('sha1').update(PAGE).digest('hex').slice(0, 16) + '"';
const BASE_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, BASE_HEADERS); return res.end();
  }
  if (url === '/healthz') {
    res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('ok');
  }
  if (url === '/' || url === '/index.html') {
    if (req.headers['if-none-match'] === PAGE_ETAG) { res.writeHead(304, { ...BASE_HEADERS, ETag: PAGE_ETAG }); return res.end(); }
    res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: PAGE_ETAG });
    return res.end(req.method === 'HEAD' ? undefined : PAGE);
  }
  res.writeHead(404, { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Bulunamadı');
});

/* ---------- odalar ---------- */
/** rooms: ad -> { name, hostId, created, peers: Map(id -> peer) }
 *  peer : { id, key, ws, p, json, at, timer } */
const rooms = new Map();
const rid = n => crypto.randomBytes(n).toString('base64url');
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const tx = (ws, obj) => { if (ws && ws.readyState === 1) ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); };
const view = peer => ({ id: peer.id, p: peer.p, at: peer.at });

function removePeer(room, peer) {
  clearTimeout(peer.timer);
  if (!room.peers.delete(peer.id)) return;
  if (peer.ws) { peer.ws.ctx.room = null; peer.ws.ctx.peer = null; }
  if (peer.id === room.hostId) return closeRoom(room);
  const host = room.peers.get(room.hostId);
  if (host) tx(host.ws, { t: 'gone', id: peer.id });
}

function closeRoom(room) {
  if (rooms.get(room.name) === room) rooms.delete(room.name);
  const gone = JSON.stringify({ t: 'gone', id: room.hostId }), end = JSON.stringify({ t: 'end' });
  for (const peer of room.peers.values()) {
    clearTimeout(peer.timer);
    const ws = peer.ws;
    if (!ws) continue;
    ws.ctx.room = null; ws.ctx.peer = null;
    tx(ws, gone); tx(ws, end);
    setTimeout(() => { try { ws.close(1000); } catch (e) {} }, 1000);
  }
  room.peers.clear();
}

function attach(ws, room, peer) {
  clearTimeout(peer.timer); peer.timer = null;
  if (peer.ws && peer.ws !== ws) {           // aynı kimlikle eski bağlantı: yenisi geçerli
    peer.ws.ctx.room = null; peer.ws.ctx.peer = null;
    try { peer.ws.terminate(); } catch (e) {}
  }
  peer.ws = ws; ws.ctx.room = room; ws.ctx.peer = peer;
  const isHost = peer.id === room.hostId;
  const host = room.peers.get(room.hostId);
  const peers = isHost ? [...room.peers.values()].map(view)
                       : [host, peer].filter((x, i, a) => x && a.indexOf(x) === i).map(view);
  tx(ws, { t: 'init', me: peer.id, key: peer.key, now: Date.now(), host: isHost, peers });
}

function onJoin(ws, m) {
  if (ws.ctx.peer) return;
  const name = typeof m.room === 'string' ? m.room : '';
  if (!ROOM_RE.test(name)) return tx(ws, { t: 'err', code: 'bad' });
  let room = rooms.get(name);

  // kopan kişi geri dönüyor
  if (typeof m.id === 'string' && typeof m.key === 'string') {
    const peer = room && room.peers.get(m.id);
    const a = peer && Buffer.from(peer.key), b = Buffer.from(m.key);
    if (!peer || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return tx(ws, { t: 'err', code: 'noroom' });
    return attach(ws, room, peer);
  }

  if (m.host === true) {
    if (room) return tx(ws, { t: 'err', code: 'taken' });
    if (rooms.size >= MAX_ROOMS) return tx(ws, { t: 'err', code: 'full' });
    room = { name, hostId: null, created: Date.now(), peers: new Map() };
    rooms.set(name, room);
  } else {
    if (!room) return tx(ws, { t: 'err', code: 'noroom' });
    if (room.peers.size >= MAX_PEERS) return tx(ws, { t: 'err', code: 'full' });
  }
  const peer = { id: rid(6), key: rid(18), ws: null, p: {}, json: '{}', at: Date.now(), timer: null };
  if (m.host === true) room.hostId = peer.id;
  room.peers.set(peer.id, peer);
  attach(ws, room, peer);
}

function onPresence(ws, m) {
  const { room, peer } = ws.ctx;
  if (!room || !peer || !isObj(m.p)) return;
  const isHost = peer.id === room.hostId;
  if (!isHost && m.p.r === 'h') return;                       // sunucu rolünü yalnızca odayı kuran alır
  const json = JSON.stringify(m.p);
  if (Buffer.byteLength(json) > (isHost ? MAX_HOST_BYTES : MAX_PLAYER_BYTES)) return;
  if (json === peer.json) return;
  peer.p = m.p; peer.json = json; peer.at = Date.now();
  const msg = JSON.stringify({ t: 'p', id: peer.id, p: peer.p, at: peer.at });
  if (isHost) { for (const other of room.peers.values()) tx(other.ws, msg); }
  else { tx(ws, msg); const host = room.peers.get(room.hostId); if (host) tx(host.ws, msg); }
}

/* ---------- bağlantılar ---------- */
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 32 * 1024, perMessageDeflate: false });

wss.on('connection', ws => {
  if (wss.clients.size > MAX_CONNS) return ws.close(1013);
  ws.ctx = { room: null, peer: null, alive: true, n: 0, t0: Date.now() };
  const joinTimer = setTimeout(() => { if (!ws.ctx.peer) ws.close(1008); }, 10000);
  ws.on('pong', () => { ws.ctx.alive = true; });
  ws.on('error', () => {});
  ws.on('message', (data, isBinary) => {
    const c = ws.ctx, now = Date.now();
    if (now - c.t0 > RATE_WINDOW_MS) { c.t0 = now; c.n = 0; }
    if (++c.n > RATE_MAX || isBinary) return ws.close(1008);
    let m; try { m = JSON.parse(data.toString()); } catch (e) { return; }
    if (!isObj(m)) return;
    if (m.t === 'join') onJoin(ws, m);
    else if (m.t === 'p') onPresence(ws, m);
    else if (m.t === 'bye') { if (c.room && c.peer) removePeer(c.room, c.peer); }
    /* 'k' (canlı tut) için yapılacak bir şey yok */
  });
  ws.on('close', () => {
    clearTimeout(joinTimer);
    const { room, peer } = ws.ctx;
    if (!room || !peer || peer.ws !== ws) return;
    peer.ws = null;
    peer.timer = setTimeout(() => removePeer(room, peer), GRACE_MS);
  });
});

// yanıt vermeyen bağlantıları düşür
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.ctx || !ws.ctx.alive) { try { ws.terminate(); } catch (e) {} continue; }
    ws.ctx.alive = false; try { ws.ping(); } catch (e) {}
  }
}, 30000).unref();

// çok eski odaları kapat
setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) if (now - room.created > ROOM_TTL_MS) closeRoom(room);
}, 600000).unref();

server.listen(PORT, '0.0.0.0', () => console.log('Passaparola ' + PORT + ' portunda çalışıyor'));

function shutdown() {
  for (const room of [...rooms.values()]) closeRoom(room);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
