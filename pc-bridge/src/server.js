'use strict';
const http = require('http');
const crypto = require('crypto');
const { lanAddresses, persistConfig } = require('./config');
const { WsHub } = require('./ws');
const qrcode = require('./qrcode');

/** Constant-time token comparison. */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function json(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isLocalRequest(req) {
  const ip = (req.socket && req.socket.remoteAddress) || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function safeParseUrl(reqUrl) {
  try {
    return new URL(reqUrl || '/', 'http://localhost');
  } catch {
    return new URL('/', 'http://localhost');
  }
}

const APP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192">
  <rect width="192" height="192" rx="44" fill="#171b26"/>
  <rect x="26" y="34" width="140" height="98" rx="22" fill="#4c8dff"/>
  <polygon points="62,132 48,162 88,132" fill="#4c8dff"/>
  <circle cx="68" cy="83" r="10" fill="#ffffff"/>
  <circle cx="96" cy="83" r="10" fill="#ffffff"/>
  <circle cx="124" cy="83" r="10" fill="#ffffff"/>
</svg>`;

/**
 * Create the HTTP + WebSocket server for AndroidOSCText v2.
 *
 * REST Routes:
 *   GET    /api/health          -> public health + authValid check
 *   GET    /api/auth/verify     -> authenticated snapshot (limits, state, presets, history)
 *   GET    /api/info            -> public LAN addresses + limits
 *   POST   /api/say             -> { text, sfx?, sendNow?, split?, sticky? }
 *   POST   /api/stream          -> { text, streamId?, suffix?, intervalMs?, idleMs? }
 *   POST   /api/stream/end      -> { text?, streamId?, sfx?, sendNow?, split?, sticky? }
 *   POST   /api/stream/cancel   -> { streamId?, clear?, finalizeSilent? }
 *   POST   /api/clear           -> silently clear chatbox & cancel sticky/stream/chunks
 *   POST   /api/typing          -> { on }
 *   POST   /api/sticky/stop     -> stop sticky keep-alive loop
 *   GET    /api/history         -> recent messages (auth)
 *   DELETE /api/history         -> clear history (auth)
 *   GET    /api/presets         -> quick phrases (auth)
 *   PUT    /api/presets         -> { presets: string[] } (auth, persisted)
 *   GET    /api/qr.svg          -> SVG pairing QR (localhost or auth only)
 *   GET    /manifest.webmanifest -> PWA manifest
 *   GET    /icon.svg            -> App icon
 *   GET    /                    -> Mobile-first PWA Web UI
 *
 * WebSocket:
 *   WS     /ws?token=<token>    -> real-time sync & low-latency commands
 */
function createServer(cfg, chatbox, log = console) {
  const history = [];
  let presets = Array.isArray(cfg.presets) ? cfg.presets.map(String).filter((s) => s.trim()) : [];
  const startedAt = Date.now();
  const version = require('../package.json').version;

  const extractToken = (req, urlObj) => {
    const header = req.headers['authorization'] || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const hdr = String(req.headers['x-aost-token'] || '').trim();
    const query = urlObj ? String(urlObj.searchParams.get('token') || '').trim() : '';
    return bearer || hdr || query;
  };

  const isAuthorized = (req, urlObj) => {
    if (!cfg.requireToken) return true;
    const provided = extractToken(req, urlObj);
    return !!provided && safeEqual(provided, cfg.token);
  };

  const requireAuth = (req, res, urlObj) => {
    if (isAuthorized(req, urlObj)) return true;
    json(res, 401, { ok: false, error: 'unauthorized', hint: 'Invalid or missing Bearer token' });
    return false;
  };

  const limitsObj = () => ({
    maxChars: cfg.maxChars,
    maxLines: cfg.maxLines,
    minIntervalMs: cfg.minIntervalMs,
    chunkIntervalMs: cfg.chunkIntervalMs,
    typingHoldMs: cfg.typingHoldMs,
    stickyIntervalMs: cfg.stickyIntervalMs,
    streamIntervalMs: cfg.streamIntervalMs,
    streamSuffix: cfg.streamSuffix,
    streamIdleMs: cfg.streamIdleMs,
  });

  const snapshot = () => ({
    version,
    osc: { host: cfg.oscHost, port: cfg.oscPort },
    limits: limitsObj(),
    state: chatbox.getState(),
    presets,
    history: history.slice(-50),
  });

  const wsHub = new WsHub({
    onConnect(client) {
      client.sendJson({ type: 'init', data: snapshot() });
    },
    async onMessage(client, rawText) {
      let msg;
      try { msg = JSON.parse(rawText); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;
      const reqId = msg.id ?? null;

      try {
        if (msg.type === 'ping') {
          client.sendJson({ type: 'pong', id: reqId, at: Date.now() });
        } else if (msg.type === 'typing') {
          const on = await chatbox.setTyping(!!msg.on);
          client.sendJson({ type: 'ack', id: reqId, ok: true, typing: on });
        } else if (msg.type === 'clear') {
          await chatbox.clear();
          client.sendJson({ type: 'ack', id: reqId, ok: true });
        } else if (msg.type === 'sticky_stop') {
          chatbox.stopSticky();
          client.sendJson({ type: 'ack', id: reqId, ok: true });
        } else if (msg.type === 'stream_update') {
          const text = typeof msg.text === 'string' ? msg.text : '';
          const result = await chatbox.streamUpdate(text, {
            streamId: msg.streamId,
            suffix: typeof msg.suffix === 'string' ? msg.suffix : undefined,
            intervalMs: msg.intervalMs,
            idleMs: msg.idleMs,
          });
          client.sendJson({ type: 'ack', id: reqId, ok: true, result });
        } else if (msg.type === 'stream_end') {
          const text = typeof msg.text === 'string' ? msg.text : '';
          const result = await chatbox.streamEnd(text, {
            streamId: msg.streamId,
            sendNow: msg.sendNow ?? cfg.sendNow,
            sfx: msg.sfx ?? cfg.sfx,
            split: !!msg.split,
            sticky: !!msg.sticky,
          });
          if (result.committed && result.text) {
            pushHistory({
              id: crypto.randomBytes(6).toString('hex'),
              at: Date.now(),
              text: result.text,
              fullText: result.rawText || chatbox.clean(text || result.text).trim(),
              chars: Array.from(result.text).length,
              chunks: result.chunks || 1,
              sticky: !!result.sticky,
              streamed: true,
            });
          }
          client.sendJson({ type: 'ack', id: reqId, ok: true, result });
        } else if (msg.type === 'stream_cancel') {
          const result = await chatbox.streamCancel({
            streamId: msg.streamId,
            clear: !!msg.clear,
            finalizeSilent: !!msg.finalizeSilent,
          });
          client.sendJson({ type: 'ack', id: reqId, ok: true, result });
        } else if (msg.type === 'say') {
          const text = typeof msg.text === 'string' ? msg.text : '';
          if (!text.trim()) throw new Error('field "text" is required');
          const result = await chatbox.send(text, {
            sendNow: msg.sendNow ?? cfg.sendNow,
            sfx: msg.sfx ?? cfg.sfx,
            split: !!msg.split,
            sticky: !!msg.sticky,
          });
          pushHistory({
            id: crypto.randomBytes(6).toString('hex'),
            at: Date.now(),
            text: result.text,
            fullText: chatbox.clean(text).trim(),
            chars: Array.from(result.text).length,
            chunks: result.chunks || 1,
            sticky: !!result.sticky,
          });
          client.sendJson({ type: 'ack', id: reqId, ok: true, result });
        }
      } catch (err) {
        client.sendJson({ type: 'ack', id: reqId, ok: false, error: err.message });
      }
    },
  });

  const pushHistory = (entry) => {
    history.push(entry);
    if (history.length > cfg.historySize) history.shift();
    wsHub.broadcast({ type: 'history', items: history.slice(-50) });
  };

  const onState = (state) => wsHub.broadcast({ type: 'state', state });
  chatbox.on('state', onState);

  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-AOST-Token');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const url = safeParseUrl(req.url);
    const route = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (route === '/api/health' && req.method === 'GET') {
        return json(res, 200, {
          ok: true,
          version,
          uptimeMs: Date.now() - startedAt,
          osc: { host: cfg.oscHost, port: cfg.oscPort },
          requiresToken: cfg.requireToken,
          authValid: isAuthorized(req, url),
          clients: wsHub.clients.size,
          state: chatbox.getState(),
        });
      }

      if (route === '/api/auth/verify' && req.method === 'GET') {
        if (!requireAuth(req, res, url)) return;
        return json(res, 200, { ok: true, ...snapshot() });
      }

      if (route === '/api/info' && req.method === 'GET') {
        return json(res, 200, {
          ok: true,
          name: 'AndroidOSCText',
          version,
          addresses: lanAddresses(),
          port: cfg.httpPort,
          limits: limitsObj(),
          requiresToken: cfg.requireToken,
          isLocal: isLocalRequest(req),
        });
      }

      if (route === '/api/say' && req.method === 'POST') {
        if (!requireAuth(req, res, url)) return;
        const raw = await readBody(req);
        let payload = {};
        try { payload = raw ? JSON.parse(raw) : {}; } catch {
          return json(res, 400, { ok: false, error: 'invalid JSON body' });
        }
        const text = payload.text;
        if (typeof text !== 'string' || !text.trim()) {
          return json(res, 400, { ok: false, error: 'field "text" is required' });
        }
        const result = await chatbox.send(text, {
          sendNow: payload.sendNow ?? cfg.sendNow,
          sfx: payload.sfx ?? cfg.sfx,
          split: !!payload.split,
          sticky: !!payload.sticky,
        });
        pushHistory({
          id: crypto.randomBytes(6).toString('hex'),
          at: Date.now(),
          text: result.text,
          fullText: chatbox.clean(text).trim(),
          chars: Array.from(result.text).length,
          chunks: result.chunks || 1,
          sticky: !!result.sticky,
        });
        return json(res, 200, { ok: true, ...result });
      }

      if (route === '/api/stream' && req.method === 'POST') {
        if (!requireAuth(req, res, url)) return;
        const raw = await readBody(req);
        let payload = {};
        try { payload = raw ? JSON.parse(raw) : {}; } catch {
          return json(res, 400, { ok: false, error: 'invalid JSON body' });
        }
        const text = typeof payload.text === 'string' ? payload.text : '';
        const result = await chatbox.streamUpdate(text, {
          streamId: payload.streamId,
          suffix: typeof payload.suffix === 'string' ? payload.suffix : undefined,
          intervalMs: payload.intervalMs,
          idleMs: payload.idleMs,
        });
        return json(res, 200, { ok: true, ...result });
      }

      if (route === '/api/stream/end' && req.method === 'POST') {
        if (!requireAuth(req, res, url)) return;
        const raw = await readBody(req);
        let payload = {};
        try { payload = raw ? JSON.parse(raw) : {}; } catch {
          return json(res, 400, { ok: false, error: 'invalid JSON body' });
        }
        const text = typeof payload.text === 'string' ? payload.text : '';
        const result = await chatbox.streamEnd(text, {
          streamId: payload.streamId,
          sendNow: payload.sendNow ?? cfg.sendNow,
          sfx: payload.sfx ?? cfg.sfx,
          split: !!payload.split,
          sticky: !!payload.sticky,
        });
        if (result.committed && result.text) {
          pushHistory({
            id: crypto.randomBytes(6).toString('hex'),
            at: Date.now(),
            text: result.text,
            fullText: result.rawText || chatbox.clean(text || result.text).trim(),
            chars: Array.from(result.text).length,
            chunks: result.chunks || 1,
            sticky: !!result.sticky,
            streamed: true,
          });
        }
        return json(res, 200, { ok: true, ...result });
      }

      if (route === '/api/stream/cancel' && req.method === 'POST') {
        if (!requireAuth(req, res, url)) return;
        const raw = await readBody(req);
        let payload = {};
        try { payload = raw ? JSON.parse(raw) : {}; } catch {
          return json(res, 400, { ok: false, error: 'invalid JSON body' });
        }
        const result = await chatbox.streamCancel({
          streamId: payload.streamId,
          clear: !!payload.clear,
          finalizeSilent: !!payload.finalizeSilent,
        });
        return json(res, 200, { ok: true, ...result });
      }

      if (route === '/api/clear' && req.method === 'POST') {
        if (!requireAuth(req, res, url)) return;
        const result = await chatbox.clear();
        return json(res, 200, { ok: true, ...result });
      }

      if (route === '/api/typing' && req.method === 'POST') {
        if (!requireAuth(req, res, url)) return;
        const raw = await readBody(req);
        let payload = {};
        try { payload = raw ? JSON.parse(raw) : {}; } catch { /* default off */ }
        const on = await chatbox.setTyping(!!payload.on);
        return json(res, 200, { ok: true, typing: on });
      }

      if (route === '/api/sticky/stop' && req.method === 'POST') {
        if (!requireAuth(req, res, url)) return;
        const stopped = chatbox.stopSticky();
        return json(res, 200, { ok: true, stopped });
      }

      if (route === '/api/history' && req.method === 'GET') {
        if (!requireAuth(req, res, url)) return;
        return json(res, 200, { ok: true, items: history.slice(-50) });
      }

      if (route === '/api/history' && req.method === 'DELETE') {
        if (!requireAuth(req, res, url)) return;
        history.length = 0;
        wsHub.broadcast({ type: 'history', items: [] });
        return json(res, 200, { ok: true });
      }

      if (route === '/api/presets' && req.method === 'GET') {
        if (!requireAuth(req, res, url)) return;
        return json(res, 200, { ok: true, presets });
      }

      if (route === '/api/presets' && req.method === 'PUT') {
        if (!requireAuth(req, res, url)) return;
        const raw = await readBody(req);
        let payload = {};
        try { payload = raw ? JSON.parse(raw) : {}; } catch {
          return json(res, 400, { ok: false, error: 'invalid JSON body' });
        }
        if (!Array.isArray(payload.presets)) {
          return json(res, 400, { ok: false, error: 'field "presets" must be an array' });
        }
        presets = payload.presets
          .map((s) => String(s ?? '').trim())
          .filter(Boolean)
          .slice(0, 40);
        cfg.presets = presets;
        if (cfg._configPath) {
          try { persistConfig(cfg._configPath, { presets }); } catch { /* ignore */ }
        }
        wsHub.broadcast({ type: 'presets', presets });
        return json(res, 200, { ok: true, presets });
      }

      if (route === '/api/qr.svg' && req.method === 'GET') {
        // Only reveal pairing URL (with token) to localhost or already-authenticated callers
        if (!isLocalRequest(req) && !isAuthorized(req, url)) {
          return json(res, 401, { ok: false, error: 'unauthorized' });
        }
        const addrs = lanAddresses();
        const requestedIp = String(url.searchParams.get('ip') || '').trim();
        const ip = requestedIp || (addrs[0] ? addrs[0].address : '127.0.0.1');
        const mode = url.searchParams.get('mode') === 'app' ? 'app' : 'web';
        const tokenPart = cfg.requireToken ? encodeURIComponent(cfg.token) : '';
        const targetUrl = mode === 'app'
          ? `aost://pair?host=${encodeURIComponent(ip)}&port=${cfg.httpPort}${tokenPart ? '&token=' + tokenPart : ''}`
          : `http://${ip}:${cfg.httpPort}/${tokenPart ? '?token=' + tokenPart : ''}`;
        const svg = qrcode.renderSvg(targetUrl);
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        return res.end(svg);
      }

      if (route === '/manifest.webmanifest' && req.method === 'GET') {
        return json(res, 200, {
          name: 'AndroidOSCText',
          short_name: 'OSCText',
          start_url: '/',
          display: 'standalone',
          background_color: '#0d1017',
          theme_color: '#0d1017',
          icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }],
        });
      }

      if (route === '/icon.svg' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
        return res.end(APP_ICON_SVG);
      }

      if (route === '/' && req.method === 'GET') {
        const page = require('./webui').render(cfg, { isLocal: isLocalRequest(req) });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(page);
      }

      return json(res, 404, { ok: false, error: 'not found', path: route });
    } catch (err) {
      log.error('[http] ' + req.method + ' ' + route + ' failed:', err.message);
      return json(res, 500, { ok: false, error: err.message });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = safeParseUrl(req.url);
    const route = url.pathname.replace(/\/+$/, '') || '/';
    if (route !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isAuthorized(req, url)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wsHub.handleUpgrade(req, socket, head);
  });

  const origClose = server.close.bind(server);
  server.close = (cb) => {
    chatbox.off('state', onState);
    wsHub.closeAll();
    return origClose(cb);
  };

  return { server, wsHub, history };
}

module.exports = { createServer, safeEqual };
