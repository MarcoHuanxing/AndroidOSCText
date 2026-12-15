'use strict';
/**
 * Minimal, zero-dependency RFC 6455 WebSocket server for Node.js http.Server.
 *
 * Supports:
 *   - HTTP Upgrade handshake
 *   - Masked client frames (text, ping, pong, close; 7-bit, 16-bit, 64-bit length)
 *   - Broadcast JSON messages to all connected clients
 *   - Periodic heartbeat ping to reap dead mobile Wi-Fi connections
 */
const crypto = require('crypto');

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 128 * 1024;

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '', 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

class WsClient {
  constructor(socket, onMessage, onClose) {
    this.socket = socket;
    this.alive = true;
    this.closed = false;
    this._buf = Buffer.alloc(0);
    this._onMessage = onMessage;
    this._onClose = onClose;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._cleanup());
    socket.on('error', () => this._cleanup());
  }

  sendJson(obj) {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    } catch {
      this._cleanup();
    }
  }

  ping() {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(0x9, Buffer.alloc(0)));
    } catch {
      this._cleanup();
    }
  }

  close(code = 1000) {
    if (this.closed) return;
    try {
      const b = Buffer.alloc(2);
      b.writeUInt16BE(code, 0);
      this.socket.write(encodeFrame(0x8, b));
      this.socket.end();
    } catch {
      /* ignore */
    }
    this._cleanup();
  }

  _cleanup() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.destroy(); } catch { /* ignore */ }
    this._onClose(this);
  }

  _onData(chunk) {
    this.alive = true;
    this._buf = Buffer.concat([this._buf, chunk]);
    if (this._buf.length > MAX_FRAME_BYTES * 2) {
      this.close(1009);
      return;
    }

    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this._buf.length < 4) return;
        len = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this._buf.length < 10) return;
        const big = this._buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) { this.close(1009); return; }
        len = Number(big);
        offset = 10;
      }

      if (len > MAX_FRAME_BYTES) { this.close(1009); return; }

      const maskBytes = masked ? 4 : 0;
      if (this._buf.length < offset + maskBytes + len) return;

      let payload;
      if (masked) {
        const mask = this._buf.subarray(offset, offset + 4);
        offset += 4;
        payload = Buffer.alloc(len);
        for (let i = 0; i < len; i++) {
          payload[i] = this._buf[offset + i] ^ mask[i & 3];
        }
      } else {
        payload = Buffer.from(this._buf.subarray(offset, offset + len));
      }
      this._buf = this._buf.subarray(offset + len);

      if (opcode === 0x8) {
        this.close(1000);
        return;
      } else if (opcode === 0x9) {
        try { this.socket.write(encodeFrame(0xa, payload)); } catch { /* ignore */ }
      } else if (opcode === 0xa) {
        this.alive = true;
      } else if (opcode === 0x1) {
        const text = payload.toString('utf8');
        this._onMessage(this, text);
      }
    }
  }
}

class WsHub {
  constructor(opts = {}) {
    this.clients = new Set();
    this.onMessage = opts.onMessage || (() => {});
    this.onConnect = opts.onConnect || (() => {});
    this._heartbeat = setInterval(() => {
      for (const c of this.clients) {
        if (!c.alive) {
          c.close(1001);
        } else {
          c.alive = false;
          c.ping();
        }
      }
    }, opts.heartbeatMs ?? 25000);
    if (this._heartbeat.unref) this._heartbeat.unref();
  }

  handleUpgrade(req, socket, head) {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return null;
    }
    const accept = crypto
      .createHash('sha1')
      .update(key.trim() + WS_MAGIC)
      .digest('base64');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );

    const client = new WsClient(
      socket,
      (c, text) => this.onMessage(c, text),
      (c) => this.clients.delete(c)
    );
    this.clients.add(client);
    if (head && head.length > 0) client._onData(head);
    this.onConnect(client);
    return client;
  }

  broadcast(obj) {
    for (const c of this.clients) c.sendJson(obj);
  }

  closeAll() {
    clearInterval(this._heartbeat);
    for (const c of this.clients) c.close(1001);
    this.clients.clear();
  }
}

module.exports = { WsHub, encodeFrame };
