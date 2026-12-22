// HTTP + WebSocket server.
//   POST /twiml        Twilio voice webhook -> TwiML that opens Conversation Relay
//   WS   /relay        Conversation Relay socket (real phone calls)
//   WS   /browser      Same protocol, from the in-browser test caller
//   GET  /api/state    App + call snapshot for the dashboard
//   GET  /api/events   Live updates (Server-Sent Events)
//   POST /api/call     Outbound "call me" (needs the access code)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const config = require('./src/config');
const store = require('./src/store');
const agent = require('./src/agent');
const llm = require('./src/llm');
const twilio = require('./src/twilio');
const { RelaySession } = require('./src/relay');

const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };

// --- small helpers ---------------------------------------------------------
function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > limit) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
}

// Per-IP budget, so a public demo link cannot burn through credits.
const buckets = new Map();
function allow(key, max, windowMs) {
  const now = Date.now();
  const b = buckets.get(key) || { n: 0, reset: now + windowMs };
  if (now > b.reset) Object.assign(b, { n: 0, reset: now + windowMs });
  b.n++;
  buckets.set(key, b);
  return b.n <= max;
}

function serveStatic(req, res) {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC)) return send(res, 403, { error: 'forbidden' });
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

function state() {
  return {
    appName: config.appName,
    agentName: agent.name,
    greeting: agent.greeting,
    mode: config.mode,
    brain: config.mode === 'live' ? config.gemini.model : 'offline demo brain',
    voice: config.voice,
    phoneNumber: config.twilio.phoneNumber || null,
    twilioReady: config.twilioReady,
    callMeLocked: Boolean(config.accessCode),
    calls: store.listCalls(),
  };
}

// --- HTTP ------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  try {
    if (pathname === '/api/health') return send(res, 200, { ok: true, mode: config.mode, llm: llm.name });

    if (pathname === '/twiml' && req.method === 'POST') {
      const raw = await readBody(req);
      const params = Object.fromEntries(new URLSearchParams(raw));
      const sig = req.headers['x-twilio-signature'];
      if (!twilio.isValidSignature(sig, twilio.publicRequestUrl(req), params)) return send(res, 403, 'invalid signature', 'text/plain');
      return send(res, 200, twilio.twiml(req.headers.host), 'text/xml');
    }

    if (pathname === '/api/state') return send(res, 200, state());

    if (pathname.startsWith('/api/calls/')) {
      const call = store.getCall(pathname.split('/').pop());
      return call ? send(res, 200, call) : send(res, 404, { error: 'not found' });
    }

    if (pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write(`retry: 2000\n\n`);
      const onEvent = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      store.bus.on('event', onEvent);
      req.on('close', () => {
        clearInterval(ping);
        store.bus.off('event', onEvent);
      });
      return;
    }

    if (pathname === '/api/call' && req.method === 'POST') {
      if (!allow('call:' + clientIp(req), 5, 60 * 60 * 1000)) return send(res, 429, { error: 'Too many calls from here. Try again later.' });
      const { to, code } = JSON.parse((await readBody(req)) || '{}');
      if (config.accessCode && code !== config.accessCode) return send(res, 401, { error: 'Wrong access code.' });
      if (!/^\+[1-9]\d{7,14}$/.test(String(to || '').replace(/[\s-]/g, ''))) return send(res, 400, { error: 'Use the full number with country code, like +91 98765 43210.' });
      const result = await twilio.placeCall(String(to).replace(/[\s-]/g, ''), req.headers.host);
      return send(res, 200, result);
    }

    if (req.method === 'GET') return serveStatic(req, res);
    send(res, 404, { error: 'not found' });
  } catch (err) {
    console.error('[http]', err.message);
    send(res, 500, { error: err.message });
  }
});

// --- WebSockets ------------------------------------------------------------
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
let browserSessions = 0;

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://x');

  if (pathname === '/relay') {
    const sig = req.headers['x-twilio-signature'];
    if (!twilio.isValidSignature(sig, twilio.publicRequestUrl(req, 'wss'), {})) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      return socket.destroy();
    }
    return wss.handleUpgrade(req, socket, head, (ws) => attach(ws, 'phone'));
  }

  if (pathname === '/browser') {
    if (browserSessions >= 6 || !allow('browser:' + clientIp(req), 30, 60 * 60 * 1000)) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      return socket.destroy();
    }
    return wss.handleUpgrade(req, socket, head, (ws) => attach(ws, 'browser'));
  }

  socket.destroy();
});

function attach(ws, channel) {
  if (channel === 'browser') browserSessions++;
  const session = new RelaySession({
    channel,
    send: (obj) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(obj)),
    close: () => ws.close(),
  });
  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    session.handle(msg);
  });
  ws.on('close', () => {
    if (channel === 'browser') browserSessions--;
    session.closed();
  });
  ws.on('error', (err) => console.error('[ws]', err.message));
}

if (require.main === module) {
  server.listen(config.port, () => {
    console.log(`${config.appName} on http://localhost:${config.port}`);
    console.log(`  brain: ${config.mode === 'live' ? 'Gemini ' + config.gemini.model : 'offline demo (set GEMINI_API_KEY for the real model)'}`);
    console.log(`  phone: ${config.twilioReady ? config.twilio.phoneNumber : 'not configured (browser test calls still work)'}`);
  });
}

module.exports = { server };
