'use strict';
// LocalBridge relay: public server. Guests hit it; it forwards through the host agent's WebSocket.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const nodePath = require('path');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = +process.env.PORT || 8080;
const BASE_DOMAIN = (process.env.BASE_DOMAIN || '').toLowerCase();      // optional: enables ID.BASE_DOMAIN
const HOST_TOKEN = process.env.HOST_TOKEN || '';                          // optional: required from agents if set
const MAX_BODY = +process.env.MAX_BODY || 25 * 1024 * 1024;               // bytes, request and response
const REQ_TIMEOUT = +process.env.REQ_TIMEOUT_MS || 30000;
const MAX_SESSIONS = +process.env.MAX_SESSIONS || 200;
const MAX_INFLIGHT = +process.env.MAX_INFLIGHT || 256;
const MAX_WS_PER_SESSION = +process.env.MAX_WS_PER_SESSION || 20;
const SESSION_TTL = (+process.env.SESSION_TTL_HOURS || 12) * 3600e3;      // offline sessions kept this long
const RATE_PER_MIN = +process.env.RATE_PER_MIN || 3000;                   // per guest IP

let LANDING = null;
try { LANDING = fs.readFileSync(nodePath.join(__dirname, 'public', 'index.html')); } catch {}
const sessions = new Map(); // id -> {id, secretHash, agent, pending, guestWs, created, lastSeen}
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newId = () => crypto.randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, 'x');
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'content-length', 'host']);
const safeHeader = (v) => !/[\r\n\0]/.test(String(v));
const log = (...a) => console.log(new Date().toISOString(), ...a);

function publicBase(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}
function sessionUrl(id, base) {
  if (BASE_DOMAIN) { const u = new URL(base); return `${u.protocol}//${id}.${BASE_DOMAIN}`; }
  return `${base}/s/${id}/`;
}

// ---- guest -> session resolution (subdomain, /s/ID/ path, or cookie set by the path form) ----
function resolve(req) {
  const host = (req.headers.host || '').toLowerCase().split(':')[0];
  let id = null, path = req.url, setCookie = false;
  if (BASE_DOMAIN && host.endsWith('.' + BASE_DOMAIN)) id = host.slice(0, -(BASE_DOMAIN.length + 1));
  const m = /^\/s\/([a-z0-9]{6,32})(\/.*|\?.*)?$/.exec(req.url);
  if (!id && m) { id = m[1]; path = m[2] ? (m[2][0] === '/' ? m[2] : '/' + m[2]) : '/'; setCookie = true; }
  if (!id) { const c = /(?:^|;\s*)lb_session=([a-z0-9]{6,32})/.exec(req.headers.cookie || ''); if (c) id = c[1]; }
  const s = id && sessions.get(id);
  return s ? { s, path, setCookie } : null;
}

// ---- rate limit ----
const hits = new Map();
setInterval(() => hits.clear(), 60000).unref();
const TRUST_PROXY = process.env.TRUST_PROXY === '1';   // set on Render: use the real guest IP from the proxy
const limited = (req) => { const ip = (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()) || req.socket.remoteAddress; const n = (hits.get(ip) || 0) + 1; hits.set(ip, n); return n > RATE_PER_MIN; };

function page(res, code, title, msg) {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="font:16px system-ui;max-width:34rem;margin:15vh auto;padding:0 1rem"><h1>${title}</h1><p>${msg}</p></body>`);
}

function landing(res) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' }); res.end(LANDING); }
const server = http.createServer((req, res) => {
  if (LANDING && (req.url === '/home' || req.url === '/home/')) return landing(res);   // always reachable, even with a session cookie
  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, sessions: sessions.size })); }
  if (limited(req)) return page(res, 429, 'Too many requests', 'Slow down and try again in a minute.');
  const r = resolve(req);
  if (!r) {
    if ((req.url === '/' || req.url === '/index.html') && LANDING) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' }); return res.end(LANDING); }
    if (req.url === '/' || req.url === '/index.html') return page(res, 200, 'LocalBridge relay', 'This server relays shared local apps. Ask the host for their share link.');
    return page(res, 404, 'Session not found', 'This share link is invalid or has expired.');
  }
  const { s, path, setCookie } = r;
  const offline = !s.agent || s.agent.readyState !== WebSocket.OPEN;
  if (offline && LANDING && req.url === '/' && !setCookie) return landing(res);   // stale session cookie: show the website instead of an error
  if (offline) return page(res, 502, 'Host is offline', 'The person sharing this app is not connected right now. Try again later.');
  if (s.pending.size >= MAX_INFLIGHT) return page(res, 503, 'Busy', 'Too many requests in flight for this session.');

  const chunks = []; let size = 0, dead = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) { dead = true; page(res, 413, 'Too large', 'Request body exceeds the limit.'); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    if (dead) return;
    const id = crypto.randomUUID();
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
    headers['x-forwarded-for'] = req.socket.remoteAddress;
    headers['x-forwarded-host'] = req.headers.host;
    headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'http';
    const timer = setTimeout(() => { s.pending.delete(id); page(res, 504, 'Timed out', 'The local app did not respond in time.'); }, REQ_TIMEOUT);
    s.pending.set(id, { res, timer, setCookie, sid: s.id });
    res.on('close', () => { if (s.pending.delete(id)) clearTimeout(timer); });   // guest left: free the slot now
    s.agent.send(JSON.stringify({ t: 'req', id, method: req.method, path, headers, body: Buffer.concat(chunks).toString('base64') }));
  });
});

function finishRes(s, m) {
  const p = s.pending.get(m.id); if (!p) return;
  clearTimeout(p.timer); s.pending.delete(m.id);
  const res = p.res; if (res.headersSent) return;
  if (m.t === 'err') return page(res, 502, 'Local app error', 'The host could not reach its local app.');
  const body = Buffer.from(m.body || '', 'base64');
  if (body.length > MAX_BODY) return page(res, 502, 'Response too large', 'The response exceeds the relay limit.');
  const h = {};
  for (const [k, v] of Object.entries(m.headers || {})) {
    const lk = k.toLowerCase();
    if (HOP.has(lk)) continue;
    const vals = Array.isArray(v) ? v : [v];
    if (!vals.every(safeHeader)) continue;
    h[k] = lk === 'set-cookie' ? vals : vals.join(', ');
  }
  if (p.setCookie) {
    const sc = [].concat(h['set-cookie'] || []);
    sc.push(`lb_session=${s.id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200`);
    h['set-cookie'] = sc;
  }
  h['content-length'] = body.length;
  res.writeHead(m.status, h);
  res.end(req_isHead(m) ? undefined : body);
}
const req_isHead = (m) => m.status === 204 || m.status === 304 || m.head;

// ---- WebSockets: /agent for hosts, everything else is a guest tunnel ----
const agentWss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY * 2 });
const guestWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/agent') {
    if (HOST_TOKEN && u.searchParams.get('token') !== HOST_TOKEN) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    return agentWss.handleUpgrade(req, socket, head, (ws) => onAgent(ws, req));
  }
  const r = resolve(req);
  if (!r || !r.s.agent || r.s.agent.readyState !== WebSocket.OPEN || r.s.guestWs.size >= MAX_WS_PER_SESSION) {
    socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return socket.destroy();
  }
  guestWss.handleUpgrade(req, socket, head, (gws) => onGuestWs(gws, req, r));
});

function onGuestWs(gws, req, { s, path }) {
  const id = crypto.randomUUID();
  const entry = { gws, ready: false, queue: [] };
  s.guestWs.set(id, entry);
  const headers = {};
  for (const k of ['cookie', 'user-agent', 'accept-language']) if (req.headers[k]) headers[k] = req.headers[k];
  const protocols = (req.headers['sec-websocket-protocol'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  s.agent.send(JSON.stringify({ t: 'wso', id, path, headers, protocols }));
  gws.on('message', (data, isBinary) => {
    const m = JSON.stringify({ t: 'wsd', id, bin: isBinary, data: Buffer.from(data).toString('base64') });
    if (!entry.ready) { if (entry.queue.length < 100) entry.queue.push(m); return; }
    if (s.agent.readyState === WebSocket.OPEN) s.agent.send(m);
  });
  gws.on('close', (code) => { s.guestWs.delete(id); if (s.agent && s.agent.readyState === WebSocket.OPEN) s.agent.send(JSON.stringify({ t: 'wsc', id, code: code === 1005 ? 1000 : code })); });
  gws.on('error', () => gws.terminate());
}

function onAgent(ws, req) {
  let s = null, alive = true;
  ws.on('pong', () => { alive = true; });
  const hb = setInterval(() => { if (!alive) return ws.terminate(); alive = false; ws.ping(); }, 20000);
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return ws.close(1003); }
    if (!s) {
      if (m.t !== 'register') return ws.close(1008);
      if (m.id && m.secret) {
        const ex = sessions.get(m.id);
        if (!ex || ex.secretHash !== hash(m.secret)) return ws.send(JSON.stringify({ t: 'denied' })) || ws.close(1008);
        s = ex; if (s.agent && s.agent !== ws) s.agent.terminate();
      } else {
        if (sessions.size >= MAX_SESSIONS) return ws.send(JSON.stringify({ t: 'denied', reason: 'full' })) || ws.close(1013);
        const secret = crypto.randomBytes(32).toString('base64url');
        s = { id: newId(), secretHash: hash(secret), agent: null, pending: new Map(), guestWs: new Map(), created: Date.now(), lastSeen: Date.now() };
        s.secret = secret; sessions.set(s.id, s);
      }
      s.agent = ws; s.lastSeen = Date.now();
      const out = { t: 'registered', id: s.id, url: sessionUrl(s.id, publicBase(req)) };
      if (s.secret) { out.secret = s.secret; delete s.secret; }
      ws.send(JSON.stringify(out)); log('session online', s.id);
      return;
    }
    s.lastSeen = Date.now();
    if (m.t === 'res' || m.t === 'err') return finishRes(s, m);
    const g = s.guestWs.get(m.id);
    if (!g) return;
    if (m.t === 'wsok') { g.ready = true; g.queue.forEach((q) => ws.send(q)); g.queue = []; }
    else if (m.t === 'wsd') g.gws.send(Buffer.from(m.data, 'base64'), { binary: !!m.bin });
    else if (m.t === 'wsc' || m.t === 'wse') g.gws.close(m.code && m.code >= 1000 && m.code < 5000 && ![1005, 1006, 1015].includes(m.code) ? m.code : 1011);
  });
  ws.on('close', () => {
    clearInterval(hb);
    if (!s || s.agent !== ws) return;
    s.agent = null; s.lastSeen = Date.now();
    for (const [id, p] of s.pending) { clearTimeout(p.timer); s.pending.delete(id); if (!p.res.headersSent) page(p.res, 502, 'Host disconnected', 'The host went offline.'); }
    for (const g of s.guestWs.values()) g.gws.close(1001);
    s.guestWs.clear(); log('session offline', s.id);
  });
}

// ---- expiry: remove sessions that have been offline too long ----
setInterval(() => { for (const [id, s] of sessions) if (!s.agent && Date.now() - s.lastSeen > SESSION_TTL) sessions.delete(id); }, 60000).unref();

if (require.main === module) server.listen(PORT, () => log(`relay listening on ${PORT}`));
module.exports = { server, sessions };
