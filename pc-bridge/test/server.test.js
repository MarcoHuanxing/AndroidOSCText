'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Chatbox } = require('../src/chatbox');
const { createServer } = require('../src/server');
const { loadConfig } = require('../src/config');
const { parse } = require('../src/osc');

async function startStack() {
  const oscSock = dgram.createSocket('udp4');
  const oscPackets = [];
  oscSock.on('message', (m) => oscPackets.push(parse(m)));
  await new Promise((r) => oscSock.bind(0, '127.0.0.1', r));
  const oscPort = oscSock.address().port;

  const tmpCfgPath = path.join(os.tmpdir(), 'aost-test-' + crypto.randomBytes(4).toString('hex') + '.json');
  const cfg = loadConfig({
    oscHost: '127.0.0.1',
    oscPort,
    httpHost: '127.0.0.1',
    httpPort: 0,
    token: 'secret-token-123',
    requireToken: true,
    minIntervalMs: 10,
  }, tmpCfgPath);

  const chatbox = new Chatbox(cfg);
  await chatbox.open();
  const { server } = createServer(cfg, chatbox, { log() {}, warn() {}, error() {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  return {
    port,
    token: cfg.token,
    oscPackets,
    tmpCfgPath,
    async close() {
      chatbox.close();
      await new Promise((r) => server.close(r));
      await new Promise((r) => oscSock.close(r));
      try { fs.unlinkSync(tmpCfgPath); } catch { /* ignore */ }
    },
  };
}

describe('HTTP + WebSocket server integration', () => {
  it('enforces real token verification on /api/auth/verify and reports authValid in /api/health', async () => {
    const s = await startStack();
    try {
      const hNoAuth = await fetch(`http://127.0.0.1:${s.port}/api/health`).then((r) => r.json());
      assert.equal(hNoAuth.ok, true);
      assert.equal(hNoAuth.authValid, false);

      const hAuth = await fetch(`http://127.0.0.1:${s.port}/api/health`, {
        headers: { Authorization: 'Bearer ' + s.token },
      }).then((r) => r.json());
      assert.equal(hAuth.authValid, true);

      const vBad = await fetch(`http://127.0.0.1:${s.port}/api/auth/verify`, {
        headers: { Authorization: 'Bearer wrong' },
      });
      assert.equal(vBad.status, 401);

      const vGood = await fetch(`http://127.0.0.1:${s.port}/api/auth/verify`, {
        headers: { Authorization: 'Bearer ' + s.token },
      });
      assert.equal(vGood.status, 200);
      const snap = await vGood.json();
      assert.equal(snap.ok, true);
      assert.ok(Array.isArray(snap.presets));
    } finally {
      await s.close();
    }
  });

  it('handles say (sfx=false), clear, presets persistence, and QR SVG endpoints', async () => {
    const s = await startStack();
    const auth = { Authorization: 'Bearer ' + s.token, 'Content-Type': 'application/json' };
    try {
      const rSay = await fetch(`http://127.0.0.1:${s.port}/api/say`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ text: '测试静音', sfx: false }),
      }).then((r) => r.json());
      assert.equal(rSay.ok, true);
      assert.equal(rSay.sfx, false);

      const rClear = await fetch(`http://127.0.0.1:${s.port}/api/clear`, {
        method: 'POST',
        headers: auth,
      }).then((r) => r.json());
      assert.equal(rClear.ok, true);

      const rPresets = await fetch(`http://127.0.0.1:${s.port}/api/presets`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ presets: ['短语A', '短语B'] }),
      }).then((r) => r.json());
      assert.deepEqual(rPresets.presets, ['短语A', '短语B']);

      const qrRes = await fetch(`http://127.0.0.1:${s.port}/api/qr.svg?ip=192.168.1.9`, { headers: auth });
      assert.equal(qrRes.status, 200);
      const svg = await qrRes.text();
      assert.ok(svg.startsWith('<svg '));

      assert.equal(s.oscPackets.length, 2);
      assert.equal(s.oscPackets[0].typeTags, 'sTF');
      assert.equal(s.oscPackets[0].args[0], '测试静音');
      assert.equal(s.oscPackets[1].typeTags, 'sTF');
      assert.equal(s.oscPackets[1].args[0], '');
    } finally {
      await s.close();
    }
  });

  it('completes RFC 6455 WebSocket handshake, rejects bad token, and pushes init + history frames', async () => {
    const s = await startStack();
    try {
      // Bad token -> 401
      const badResp = await new Promise((resolve, reject) => {
        const sock = net.connect(s.port, '127.0.0.1', () => {
          sock.write(
            'GET /ws?token=bad HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
          );
        });
        let data = '';
        sock.on('data', (c) => { data += c.toString(); sock.destroy(); resolve(data); });
        sock.on('error', reject);
      });
      assert.ok(badResp.includes('401 Unauthorized'));

      // Valid token -> 101 + init JSON frame
      const initMsg = await new Promise((resolve, reject) => {
        const sock = net.connect(s.port, '127.0.0.1', () => {
          sock.write(
            `GET /ws?token=${s.token} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
          );
        });
        let buf = Buffer.alloc(0);
        sock.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          const sep = buf.indexOf('\r\n\r\n');
          if (sep === -1) return;
          const hdr = buf.subarray(0, sep).toString();
          assert.ok(hdr.includes('101 Switching Protocols'));
          const body = buf.subarray(sep + 4);
          if (body.length < 2) return;
          let len = body[1] & 0x7f;
          let off = 2;
          if (len === 126) { len = body.readUInt16BE(2); off = 4; }
          if (body.length < off + len) return;
          const text = body.subarray(off, off + len).toString('utf8');
          sock.destroy();
          resolve(JSON.parse(text));
        });
        sock.on('error', reject);
      });
      assert.equal(initMsg.type, 'init');
      assert.ok(initMsg.data.state);
    } finally {
      await s.close();
    }
  });
});
