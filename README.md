# LocalBridge

Share a web app running on your computer with anyone, through a public link.

    your app (localhost:3000) <-- agent (your PC) --outbound WSS--> relay (public server) <-- guest browser

Two programs, one dependency (`ws`), Node 18+:

- `relay/server.js` runs on a **public server** (Render, a VPS, etc.).
- `agent/agent.js` runs on **your computer**, next to your project.

## 1. Deploy the relay (once)

Another laptop can only open your link if the relay is on the public internet. `localhost` on your PC is not reachable by anyone else, and nothing can fix that without a public server.

**Render (free tier works):**
1. Push this folder to a GitHub repository.
2. Render dashboard: New > Web Service > pick the repo.
3. Build command: `npm install`  Start command: `node relay/server.js`
4. Environment variables (Settings > Environment):
   - `PUBLIC_URL` = `https://YOUR-SERVICE.onrender.com`  (shown after the first deploy; then redeploy)
   - `TRUST_PROXY` = `1` (so rate limits use each guest's real IP behind Render's proxy)
   - `HOST_TOKEN` = a long random string (only your agents can then create sessions). Generate in PowerShell:
     `[Convert]::ToBase64String((1..32 | % { Get-Random -Max 256 }) -as [byte[]])`
5. Open `https://YOUR-SERVICE.onrender.com/health`. It should print `{"ok":true,...}`.

Free Render services sleep after inactivity (first request is slow) and restart often. A restart drops sessions; the agent reconnects but gets a new link. Use a paid plan or your own VPS for stable links.

## 2. Run the agent on your computer (PowerShell)

    cd LocalBridge-New
    npm install
    $env:RELAY_URL = "https://YOUR-SERVICE.onrender.com"
    $env:HOST_TOKEN = "the-token-you-set-on-render"
    npm run agent

Open http://127.0.0.1:4040, type your local URL (for example `http://localhost:5173`), press **Start Sharing**, and copy the link. Open it on another laptop.

Command-line alternative: `node agent/agent.js http://localhost:5173`

Keep your project server, the agent, and your internet connection running while sharing.

## Local test without deploying

    npm test                                   # 14 automated end-to-end tests
    $env:PORT=8080; npm run relay              # terminal 1
    npm run agent                              # terminal 2 (RELAY_URL defaults to ws://localhost:8080)

This only proves it works on one machine. Other laptops need the public relay.

## How guest links work

Link: `https://relay/s/SESSION/`. The first visit sets an HttpOnly cookie that binds that browser to the session, so root-relative requests such as `/assets/app.js` and `/api/...` reach your app without any path changes. For per-session hostnames (`https://SESSION.share.example.com`), set `BASE_DOMAIN=share.example.com` on the relay and add wildcard DNS `*.share.example.com` plus a wildcard TLS certificate (for example Cloudflare or Caddy in front of the relay). Render does not issue wildcard certificates itself.

## Configuration (relay)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 8080 | listen port (Render sets it) |
| `PUBLIC_URL` | from request | public https URL of the relay |
| `HOST_TOKEN` | none | required from agents when set. **Set it.** |
| `BASE_DOMAIN` | none | enable subdomain links |
| `MAX_BODY` | 25 MB | max request and response body |
| `REQ_TIMEOUT_MS` | 30000 | per request |
| `MAX_SESSIONS`, `MAX_INFLIGHT`, `MAX_WS_PER_SESSION`, `RATE_PER_MIN`, `SESSION_TTL_HOURS` | 200, 256, 20, 3000, 12 | limits |

## Security

- The agent forwards only to the one loopback target you enter. Other hosts are rejected (SSRF guard), and guests cannot choose a target.
- The relay never connects to your machine; your agent connects out. No router changes.
- Session IDs are random; the agent's resume secret is 256-bit and stored hashed on the relay.
- The control page binds to 127.0.0.1 and rejects foreign Host and Origin headers.
- Limits on body size, concurrency, rate, and WebSocket count; header values are checked for CR/LF.
- **Anyone with the link can use your app** while the session is online. There is no access-code feature yet. Do not share apps that expose private data.

## Known limitations (honest list)

- Bodies are buffered in memory and capped (25 MB default). No streaming, so very large files, video streaming and server-sent events are not supported.
- One guest browser can be bound to one session at a time (the cookie). Opening a second share link in the same browser switches sessions.
- Apps that put absolute `http://localhost:PORT` URLs into their HTML or JS are not rewritten and will break for guests.
- OAuth and similar flows tied to registered localhost redirect URLs need extra configuration.
- Vite/Django/Spring may reject unknown hosts. The agent sends the local `Host` header to avoid this, and the original in `X-Forwarded-Host`.
- Relay state is in memory: a relay restart ends all sessions.
- Tested here with a plain Node HTTP/WebSocket app only (14 tests). Not yet tested against React/Vite, Flask, Django, Spring Boot, or Next.js. There is no Electron desktop app or Windows installer yet; the agent's browser control page is the interface.
