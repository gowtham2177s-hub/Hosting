'use strict';
// LocalBridge host agent: runs on the host's computer. Connects OUT to the relay and forwards
// guest traffic to ONE configured loopback target. Also serves a small local control page.
const http = require('http');
const https = require('https');
const { WebSocket } = require('ws');

const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'host']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function parseTarget(input, allowRemote = false) {
  let v = String(input || '').trim();
  if (!v) throw new Error('Enter a local URL, e.g. http://localhost:3000');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = 'http://' + v;
  const u = new URL(v);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http:// and https:// targets are supported');
  if (!allowRemote && !LOOPBACK.has(u.hostname)) throw new Error('Only localhost / 127.0.0.1 targets are allowed');
  if (u.username || u.password) throw new Error('Credentials in the URL are not allowed');
  return u;
}

class Sharer {
  constructor({ target, relay, token, allowRemote = false, onEvent = () => {} }) {
    this.target = parseTarget(target, allowRemote);
    this.relay = relay.replace(/\/$/, '').replace(/^http/, 'ws');
    this.token = token || '';
    this.onEvent = onEvent;
    this.state = { status: 'idle', url: null, id: null, error: null, since: null };
    this.stopped = true; this.ws = null; this.secret = null; this.backoff = 1000; this.localWs = new Map();
  }
  set(p) { Object.assign(this.state, p); this.onEvent(this.state); }
  start() {
    this.stopped = false; this.set({ status: 'connecting', error: null });
    return new Promise((resolve, reject) => { this._first = { resolve, reject }; this._connect(); });
  }
  _connect() {
    const q = this.token ? `?token=${encodeURIComponent(this.token)}` : '';
    const ws = this.ws = new WebSocket(`${this.relay}/agent${q}`, { maxPayload: 64 * 1024 * 1024 });
    ws.on('open', () => { this.backoff = 1000; ws.send(JSON.stringify({ t: 'register', id: this.state.id || undefined, secret: this.secret || undefined })); });
    ws.on('message', (raw) => { let m; try { m = JSON.parse(raw); } catch { return; } this._msg(m); });
    ws.on('error', (e) => { if (this._first) { this._first.reject(new Error('Cannot reach relay: ' + (e.message || 'connection failed'))); this._first = null; this.stopped = true; this.set({ status: 'idle', error: 'Cannot reach relay' }); } });
    ws.on('close', () => {
      this._closeLocal();
      if (this.stopped) return;
      this.set({ status: 'reconnecting' });
      setTimeout(() => { if (!this.stopped) this._connect(); }, this.backoff);
      this.backoff = Math.min(this.backoff * 2, 15000);
    });
  }
  _msg(m) {
    if (m.t === 'registered') {
      if (m.secret) this.secret = m.secret;
      this.set({ status: 'online', url: m.url, id: m.id, error: null, since: this.state.since || Date.now() });
      if (this._first) { this._first.resolve(m.url); this._first = null; }
    } else if (m.t === 'denied') {
      this.stopped = true; this.set({ status: 'idle', error: m.reason === 'full' ? 'Relay is full' : 'Relay rejected this agent (check token)' });
      if (this._first) { this._first.reject(new Error(this.state.error)); this._first = null; }
    } else if (m.t === 'req') this._http(m);
    else if (m.t === 'wso') this._wsOpen(m);
    else if (m.t === 'wsd') { const l = this.localWs.get(m.id); if (l && l.readyState === WebSocket.OPEN) l.send(Buffer.from(m.data, 'base64'), { binary: !!m.bin }); }
    else if (m.t === 'wsc') { const l = this.localWs.get(m.id); if (l) l.close(m.code && m.code >= 1000 && m.code !== 1005 ? m.code : 1000); this.localWs.delete(m.id); }
  }
  _send(o) { if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(o)); }
  _hosts() {
    const h = this.target.hostname.replace(/^\[|\]$/g, '');
    if (h !== 'localhost') return [h];
    return this.localHost === '::1' ? ['::1', '127.0.0.1'] : ['127.0.0.1', '::1'];   // dev servers may listen on IPv4 or IPv6 only
  }
  _http(m) {
    const t = this.target, lib = t.protocol === 'https:' ? https : http;
    const headers = {};
    for (const [k, v] of Object.entries(m.headers || {})) if (!HOP.has(k.toLowerCase())) headers[k] = v;
    headers.host = t.host;                       // frameworks (Vite, Django) expect their own host
    if (headers.origin) headers.origin = t.origin;
    const body = Buffer.from(m.body || '', 'base64');
    if (body.length) headers['content-length'] = body.length;
    const hosts = this._hosts();
    const attempt = (i) => {
      const req = lib.request({ hostname: hosts[i], port: t.port || (t.protocol === 'https:' ? 443 : 80), method: m.method, path: m.path, headers, timeout: 25000, rejectUnauthorized: false }, (res) => {
        this.localHost = hosts[i];
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const h = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (HOP.has(k)) continue;
            if (k === 'location') { try { const l = new URL(v, t); if (l.origin === t.origin) { h[k] = l.pathname + l.search + l.hash; continue; } } catch {} }
            if (k === 'set-cookie') { h[k] = v.map((c) => c.replace(/;\s*domain=[^;]*/ig, '').replace(/;\s*secure/ig, '')); continue; }
            h[k] = v;
          }
          this._send({ t: 'res', id: m.id, status: res.statusCode, headers: h, body: Buffer.concat(chunks).toString('base64') });
        });
        res.on('error', () => this._send({ t: 'err', id: m.id }));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e) => {
        if (i + 1 < hosts.length && (e.code === 'ECONNREFUSED' || e.code === 'EADDRNOTAVAIL')) return attempt(i + 1);
        console.error(`[agent] cannot reach ${t.protocol}//${t.host}: ${e.code || e.message}. Is the app running, and on which address does it listen?`);
        this._send({ t: 'err', id: m.id });
      });
      req.end(body);
    };
    attempt(0);
  }
  _wsOpen(m) {
    const t = this.target;
    const wh = this._hosts()[0]; const url = `${t.protocol === 'https:' ? 'wss' : 'ws'}://${wh.includes(':') ? '[' + wh + ']' : wh}${t.port ? ':' + t.port : ''}${m.path}`;
    const headers = { host: t.host, origin: t.origin };
    if (m.headers && m.headers.cookie) headers.cookie = m.headers.cookie;
    const l = new WebSocket(url, m.protocols && m.protocols.length ? m.protocols : undefined, { headers, rejectUnauthorized: false });
    this.localWs.set(m.id, l);
    l.on('open', () => this._send({ t: 'wsok', id: m.id }));
    l.on('message', (d, bin) => this._send({ t: 'wsd', id: m.id, bin, data: Buffer.from(d).toString('base64') }));
    l.on('close', (code) => { this.localWs.delete(m.id); this._send({ t: 'wsc', id: m.id, code }); });
    l.on('error', () => { this.localWs.delete(m.id); this._send({ t: 'wse', id: m.id }); });
  }
  _closeLocal() { for (const l of this.localWs.values()) try { l.terminate(); } catch {} this.localWs.clear(); }
  stop() {
    this.stopped = true;
    if (this.ws) try { this.ws.close(); } catch {}
    this._closeLocal();
    this.secret = null; this.set({ status: 'idle', url: null, id: null, since: null, error: null });
  }
}

// ---------------- local control UI (127.0.0.1 only) ----------------
const UI = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>LocalBridge</title>
<style>body{font:16px system-ui;max-width:40rem;margin:6vh auto;padding:0 1rem;color:#12202b}h1{margin:0 0 .3rem}input{font:inherit;padding:.6rem;width:100%;box-sizing:border-box;margin:.3rem 0 .8rem;border:2px solid #c9d4dc;border-radius:8px}
button{font:inherit;font-weight:700;padding:.6rem 1.1rem;border:2px solid #12202b;border-radius:8px;background:#ffd23f;cursor:pointer;margin-right:.5rem}button:disabled{opacity:.5}
.box{background:#eef2f5;border-radius:10px;padding:1rem;margin-top:1rem}code{word-break:break-all;display:block;background:#12202b;color:#e7f0f7;padding:.7rem;border-radius:8px}.err{color:#b00020}.dot{display:inline-block;width:.7rem;height:.7rem;border-radius:50%;background:#999;margin-right:.4rem}.on{background:#1a9b4b}.mid{background:#e0a800}</style>
<h1>LocalBridge</h1><p>Share a project running on this computer.</p>
<label for=t>Local project URL</label><input id=t value="http://localhost:3000" spellcheck=false>
<button id=go>Start Sharing</button><button id=stop disabled>Stop Sharing</button>
<p id=err class=err></p>
<div class=box><div><span id=dot class=dot></span><b id=st>Not sharing</b></div><div id=info></div></div>
<p style="font-size:.9rem;color:#4b5f6e">Keep this window, your project server, and your internet connection running while sharing.</p>
<script>
const $=id=>document.getElementById(id);
async function api(p,b){const r=await fetch(p,{method:b?'POST':'GET',headers:{'content-type':'application/json'},body:b?JSON.stringify(b):undefined});return r.json()}
function render(s){const on=s.status==='online';$('dot').className='dot '+(on?'on':s.status==='idle'?'':'mid');
$('st').textContent={idle:'Not sharing',connecting:'Connecting...',online:'Online: sharing',reconnecting:'Reconnecting...'}[s.status]||s.status;
$('go').disabled=s.status!=='idle';$('stop').disabled=s.status==='idle';
$('info').innerHTML=s.url?'<p>Public link</p><code id=u></code><p><button id=cp>Copy Link</button> Session: <b id=sid></b></p>':'';
if(s.url){$('u').textContent=s.url;$('sid').textContent=s.id;$('cp').onclick=()=>navigator.clipboard.writeText(s.url).then(()=>$('cp').textContent='Copied')}}
$('go').onclick=async()=>{$('err').textContent='';const r=await api('/api/start',{target:$('t').value});if(r.error)$('err').textContent=r.error;render(r.state)};
$('stop').onclick=async()=>render((await api('/api/stop',{})).state);
setInterval(async()=>render(await api('/api/status')),1500);api('/api/status').then(render);
</script>`;

function startUi({ relay, token, port = 4040, allowRemote = false }) {
  let sharer = null;
  const status = () => (sharer ? sharer.state : { status: 'idle' });
  const srv = http.createServer((req, res) => {
    const host = (req.headers.host || '').split(':')[0];
    const origin = req.headers.origin;
    let siteOrigin = ''; try { siteOrigin = new URL(relay).origin; } catch {}
    const sameOrigin = origin && new URL(origin).host === req.headers.host;
    const fromSite = origin && origin === siteOrigin;           // the LocalBridge website served by your own relay
    if (!['127.0.0.1', 'localhost'].includes(host) || (origin && !sameOrigin && !fromSite)) { res.writeHead(403); return res.end('forbidden'); }   // blocks DNS rebinding / other websites
    if (fromSite) { res.setHeader('access-control-allow-origin', origin); res.setHeader('access-control-allow-private-network', 'true'); res.setHeader('access-control-allow-headers', 'content-type'); res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS'); res.setHeader('vary', 'origin'); }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const json = (c, o) => { res.setHeader('content-type', 'application/json'); res.writeHead(c); res.end(JSON.stringify(o)); };
    if (req.method === 'GET' && req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(UI); }
    if (req.url === '/api/status') return json(200, status());
    let body = ''; req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
      if (req.url === '/api/start' && req.method === 'POST') {
        try {
          if (sharer && sharer.state.status !== 'idle') throw new Error('Already sharing');
          sharer = new Sharer({ target: b.target, relay, token, allowRemote });
          await sharer.start(); json(200, { state: status() });
        } catch (e) { json(200, { error: e.message, state: status() }); }
      } else if (req.url === '/api/stop' && req.method === 'POST') { if (sharer) sharer.stop(); json(200, { state: status() }); }
      else json(404, {});
    });
  });
  srv.listen(port, '127.0.0.1', () => console.log(`LocalBridge control page: http://127.0.0.1:${port}`));
  return { srv, getSharer: () => sharer };
}

module.exports = { Sharer, parseTarget, startUi };

if (require.main === module) {
  const args = process.argv.slice(2);
  const relay = process.env.RELAY_URL || 'ws://localhost:8080';
  const token = process.env.HOST_TOKEN || '';
  if (args[0] && !args[0].startsWith('--')) {
    const s = new Sharer({ target: args[0], relay, token, onEvent: (st) => console.log('[status]', st.status, st.url || '') });
    s.start().then((u) => console.log('Share this link:', u)).catch((e) => { console.error(e.message); process.exit(1); });
    process.on('SIGINT', () => { s.stop(); process.exit(0); });
  } else startUi({ relay, token, port: +process.env.UI_PORT || 4040 });
}
