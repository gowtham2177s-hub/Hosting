'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const { Sharer, parseTarget } = require('../agent/agent.js');

process.env.PORT = '0';
const { server: relay } = require('../relay/server.js');

function listen(srv) { return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port))); }
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 128, 1]);

function makeApp() {
  const app = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.url === '/') { res.setHeader('set-cookie', 'app=1; Path=/; Domain=localhost; Secure'); res.setHeader('content-type', 'text/html'); return res.end('<link rel=stylesheet href="/style.css"><script src="/app.js"></script>hello'); }
      if (req.url === '/style.css') { res.setHeader('content-type', 'text/css'); return res.end('body{}'); }
      if (req.url === '/app.js') { res.setHeader('content-type', 'application/javascript'); return res.end('1'); }
      if (req.url === '/logo.png') { res.setHeader('content-type', 'image/png'); return res.end(png); }
      if (req.url.startsWith('/api/echo')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ method: req.method, url: req.url, body: body.toString(), host: req.headers.host, ct: req.headers['content-type'] })); }
      if (req.url === '/redir') { res.writeHead(302, { location: `http://${req.headers.host}/dest` }); return res.end(); }
      if (req.url === '/dest') return res.end('dest');
      if (req.url === '/teapot') { res.statusCode = 418; return res.end('tea'); }
      if (req.url === '/big') return res.end(Buffer.alloc(3 * 1024 * 1024, 7));
      res.statusCode = 404; res.end('nope');
    });
  });
  const wss = new WebSocketServer({ server: app });
  wss.on('connection', (ws) => ws.on('message', (d, bin) => ws.send(bin ? d : 'echo:' + d)));
  return app;
}

let relayPort, appPort, appPort2, s1, s2, base1, base2;
test.before(async () => {
  relayPort = await listen(relay);
  appPort = await listen(makeApp());
  appPort2 = await listen(http.createServer((q, r) => r.end('second app')));
  const relayUrl = `http://127.0.0.1:${relayPort}`;
  s1 = new Sharer({ target: `http://localhost:${appPort}`, relay: relayUrl }); base1 = await s1.start();
  s2 = new Sharer({ target: `http://127.0.0.1:${appPort2}`, relay: relayUrl }); base2 = await s2.start();
});
test.after(() => { s1.stop(); s2.stop(); relay.close(); setTimeout(() => process.exit(0), 100).unref(); });

const cookieOf = (r) => (r.headers.getSetCookie().find((c) => c.startsWith('lb_session')) || '').split(';')[0];

test('session URL is returned and guest page loads', async () => {
  assert.match(base1, /\/s\/[a-z0-9]+\/$/);
  const r = await fetch(base1); assert.equal(r.status, 200);
  assert.match(await r.text(), /hello/);
});
test('root-relative assets, binary and cookie handling work via session cookie', async () => {
  const first = await fetch(base1); const ck = cookieOf(first); assert.ok(ck);
  const h = { cookie: ck };
  assert.equal((await fetch(new URL('/style.css', base1), { headers: h })).headers.get('content-type'), 'text/css');
  assert.equal(await (await fetch(new URL('/app.js', base1), { headers: h })).text(), '1');
  assert.deepEqual(Buffer.from(await (await fetch(new URL('/logo.png', base1), { headers: h })).arrayBuffer()), png);
  const app = first.headers.getSetCookie().find((c) => c.startsWith('app='));
  assert.ok(app && !/domain=|secure/i.test(app));
});
test('POST body, query string, content type, host rewrite', async () => {
  const ck = cookieOf(await fetch(base1));
  const r = await fetch(new URL('/api/echo?a=1&b=2', base1), { method: 'POST', headers: { cookie: ck, 'content-type': 'application/json' }, body: '{"x":1}' });
  const j = await r.json();
  assert.equal(j.method, 'POST'); assert.equal(j.url, '/api/echo?a=1&b=2'); assert.equal(j.body, '{"x":1}');
  assert.equal(j.ct, 'application/json'); assert.equal(j.host, `localhost:${appPort}`);
});
test('all methods, status codes, redirect', async () => {
  const ck = cookieOf(await fetch(base1)); const h = { cookie: ck };
  for (const m of ['PUT', 'PATCH', 'DELETE']) assert.equal((await (await fetch(new URL('/api/echo', base1), { method: m, headers: h, body: 'x' })).json()).method, m);
  assert.equal((await fetch(new URL('/teapot', base1), { headers: h })).status, 418);
  assert.equal((await fetch(new URL('/missing', base1), { headers: h })).status, 404);
  const r = await fetch(new URL('/redir', base1), { headers: h, redirect: 'manual' });
  assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/dest');
  assert.equal((await fetch(new URL('/', base1), { method: 'HEAD', headers: h })).status, 200);
});
test('large download (3 MB) is intact', async () => {
  const ck = cookieOf(await fetch(base1));
  const b = Buffer.from(await (await fetch(new URL('/big', base1), { headers: { cookie: ck } })).arrayBuffer());
  assert.equal(b.length, 3 * 1024 * 1024); assert.equal(b[12345], 7);
});
test('upload of 5 MB body round-trips', async () => {
  const ck = cookieOf(await fetch(base1)); const body = 'a'.repeat(5 * 1024 * 1024);
  const j = await (await fetch(new URL('/api/echo', base1), { method: 'POST', headers: { cookie: ck }, body })).json();
  assert.equal(j.body.length, body.length);
});
test('two sessions are isolated', async () => {
  assert.notEqual(base1, base2);
  assert.equal(await (await fetch(base2)).text(), 'second app');
  assert.match(await (await fetch(base1)).text(), /hello/);
});
test('unknown session and invalid ids get 404', async () => {
  assert.equal((await fetch(`http://127.0.0.1:${relayPort}/s/zzzzzzzzzz/`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${relayPort}/`, { headers: { cookie: 'lb_session=nope1234' } })).status, 200);
});
test('WebSocket text and binary, both directions, multiple connections', async () => {
  const wsUrl = base1.replace('http', 'ws');
  const open = () => new Promise((res, rej) => { const w = new WebSocket(wsUrl); w.on('open', () => res(w)); w.on('error', rej); });
  const [a, b] = await Promise.all([open(), open()]);
  const got = (w) => new Promise((r) => w.once('message', (d, bin) => r({ d, bin })));
  let p = got(a); a.send('hi'); assert.equal((await p).d.toString(), 'echo:hi');
  p = got(b); b.send(Buffer.from([1, 2, 3])); const m = await p; assert.ok(m.bin); assert.deepEqual([...m.d], [1, 2, 3]);
  a.close(); b.close();
});
test('WebSocket to unknown session is rejected', async () => {
  await assert.rejects(new Promise((res, rej) => { const w = new WebSocket(`ws://127.0.0.1:${relayPort}/s/nonexist1/`); w.on('open', res); w.on('error', rej); }));
});
test('target validation blocks non-loopback (SSRF guard)', () => {
  assert.throws(() => parseTarget('http://169.254.169.254/'));
  assert.throws(() => parseTarget('http://example.com'));
  assert.throws(() => parseTarget('file:///etc/passwd'));
  assert.equal(parseTarget('localhost:5173').port, '5173');
});
test('local app down gives a clear 502', async () => {
  const dead = new Sharer({ target: 'http://127.0.0.1:1', relay: `http://127.0.0.1:${relayPort}` }); const u = await dead.start();
  const r = await fetch(u); assert.equal(r.status, 502); dead.stop();
});
test('agent reconnects and resumes the same URL; offline page while disconnected', async () => {
  s1.ws.terminate();
  await new Promise((r) => setTimeout(r, 150));
  const off = await fetch(base1); assert.equal(off.status, 502);
  await new Promise((r) => { const t = setInterval(() => { if (s1.state.status === 'online') { clearInterval(t); r(); } }, 100); });
  assert.equal(s1.state.url, base1);
  assert.equal((await fetch(base1)).status, 200);
});
test('stopped session stops serving after stop()', async () => {
  const t = new Sharer({ target: `http://127.0.0.1:${appPort2}`, relay: `http://127.0.0.1:${relayPort}` }); const u = await t.start();
  assert.equal((await fetch(u)).status, 200); t.stop(); await new Promise((r) => setTimeout(r, 200));
  assert.equal((await fetch(u)).status, 502);
});
test('relay home page serves the product website', async () => {
  const r = await fetch(`http://127.0.0.1:${relayPort}/`); const b = await r.text();
  assert.equal(r.status, 200); assert.match(b, /Your localhost, one link away/);
  assert.equal((await fetch(`http://127.0.0.1:${relayPort}/health`)).status, 200);
});

test('agent control API: only the relay website origin may call it cross-site', async () => {
  const { startUi } = require('../agent/agent.js');
  const relayUrl = `http://127.0.0.1:${relayPort}`;
  const { srv } = startUi({ relay: relayUrl, port: 0 });
  await new Promise((r) => srv.once('listening', r));
  const port = srv.address().port;
  const call = (origin, method = 'GET') => new Promise((res, rej) => {
    const q = http.request({ host: '127.0.0.1', port, path: '/api/status', method, headers: origin ? { origin } : {} }, (r) => { r.resume(); res({ s: r.statusCode, h: r.headers }); });
    q.on('error', rej); q.end();
  });
  assert.equal((await call()).s, 200);
  const ok = await call(relayUrl, 'OPTIONS'); assert.equal(ok.s, 204); assert.equal(ok.h['access-control-allow-origin'], relayUrl); assert.equal(ok.h['access-control-allow-private-network'], 'true');
  assert.equal((await call('https://evil.example', 'OPTIONS')).s, 403);
  assert.equal((await call('https://evil.example')).s, 403);
  srv.close();
});

test('website stays reachable: /home always, and / when the cookie session is offline', async () => {
  const base = `http://127.0.0.1:${relayPort}`;
  const home = await fetch(base + '/home', { headers: { cookie: 'lb_session=' + base1.split('/s/')[1].replace('/', '') } });
  assert.match(await home.text(), /Your localhost, one link away/);
  const dead = new Sharer({ target: `http://127.0.0.1:${appPort2}`, relay: base }); const u = await dead.start();
  const id = u.split('/s/')[1].replace('/', ''); dead.stop(); await new Promise((r) => setTimeout(r, 200));
  const r = await fetch(base + '/', { headers: { cookie: 'lb_session=' + id } });
  assert.equal(r.status, 200); assert.match(await r.text(), /Your localhost, one link away/);
});
