'use strict';
const dgram = require('dgram');
const { EventEmitter } = require('events');
const { buildMessage } = require('./osc');

/**
 * VRChat Chatbox OSC driver & state machine.
 *
 * Protocol (VRChat OSC Chatbox):
 *   /chatbox/input  [string text, bool sendImmediately, bool playNotificationSfx]
 *                   -> OSC 1.1 type tags ",sTT" / ",sTF" / ",sFT" / ",sFF"
 *   /chatbox/typing [bool on]
 *                   -> OSC 1.1 type tag ",T" or ",F"
 *
 * Key guarantees:
 *   - Correct OSC 1.1 T/F encoding (honours sendNow and sfx flags!)
 *   - Clean clear() support (empty string with sfx=false)
 *   - Typing indicator timer ALWAYS renews on repeated setTyping(true) calls
 *     and auto-resets on send() / clear()
 *   - Smart pagination for long texts (>144 code points or >9 lines)
 *   - Sticky / AFK silent keep-alive refresh loop
 *   - Serialised rate-limited queue with generation cancellation
 */
class Chatbox extends EventEmitter {
  constructor(options = {}) {
    super();
    this.host = options.host || options.oscHost || '127.0.0.1';
    this.port = options.port || options.oscPort || 9000;
    this.maxChars = options.maxChars ?? 144;
    this.maxLines = options.maxLines ?? 9;
    this.minIntervalMs = options.minIntervalMs ?? 1100;
    this.chunkIntervalMs = options.chunkIntervalMs ?? 3200;
    this.typingHoldMs = options.typingHoldMs ?? 4000;
    this.stickyIntervalMs = options.stickyIntervalMs ?? 12000;

    this.socket = null;
    this.lastSentAt = 0;
    this.typingOn = false;
    this.typingTimer = null;

    this.sticky = null; // { text, intervalMs, timer }
    this.lastText = '';
    this.lastSentTimestamp = 0;
    this.chunkProgress = null; // { current, total }

    this.stats = { sent: 0, cleared: 0, errors: 0 };
    this._queue = Promise.resolve();
    this._chunkGen = 0;
  }

  async open() {
    if (this.socket) return this;
    this.socket = dgram.createSocket('udp4');
    await new Promise((resolve, reject) => {
      const onErr = (err) => { this.socket.off('listening', onOk); reject(err); };
      const onOk = () => { this.socket.off('error', onErr); resolve(); };
      this.socket.once('error', onErr);
      this.socket.once('listening', onOk);
      this.socket.bind(0);
    });
    this.socket.on('error', (err) => {
      this.stats.errors++;
      this.emit('error', err);
    });
    return this;
  }

  close() {
    this._chunkGen++;
    this._clearTypingTimer();
    this._clearStickyTimer();
    this.typingOn = false;
    this.sticky = null;
    this.chunkProgress = null;
    if (this.socket) {
      try { this.socket.close(); } catch { /* already closed */ }
      this.socket = null;
    }
  }

  /** Public snapshot for HTTP & WebSocket clients. */
  getState() {
    return {
      typing: this.typingOn,
      sticky: this.sticky ? { active: true, text: this.sticky.text, intervalMs: this.sticky.intervalMs } : { active: false, text: '', intervalMs: this.stickyIntervalMs },
      lastText: this.lastText,
      lastSentAt: this.lastSentTimestamp,
      chunkProgress: this.chunkProgress,
      stats: { ...this.stats },
    };
  }

  _emitState() {
    this.emit('state', this.getState());
  }

  _clearTypingTimer() {
    if (this.typingTimer) {
      clearTimeout(this.typingTimer);
      this.typingTimer = null;
    }
  }

  _clearStickyTimer() {
    if (this.sticky && this.sticky.timer) {
      clearInterval(this.sticky.timer);
      this.sticky.timer = null;
    }
  }

  /** Clean control chars and normalise newlines/tabs without truncating. */
  clean(text) {
    let s = String(text ?? '');
    s = s.replace(/\r\n?/g, '\n');
    s = s.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '');
    s = s.replace(/\t/g, '    ');
    return s;
  }

  /** Normalise and hard-cap to a single Chatbox frame (maxLines & maxChars code points). */
  normalise(text) {
    let s = this.clean(text);
    const lines = s.split('\n');
    if (lines.length > this.maxLines) {
      s = lines.slice(0, this.maxLines).join('\n');
    }
    const chars = Array.from(s);
    if (chars.length > this.maxChars) {
      s = chars.slice(0, this.maxChars).join('');
    }
    return s;
  }

  /**
   * Split arbitrary text into 1 or more valid Chatbox frames respecting
   * maxChars (code points) and maxLines, preserving emoji/surrogate pairs
   * and preferring natural break points (newline, punctuation, space).
   */
  splitChunks(text) {
    const cleaned = this.clean(text).trim();
    if (!cleaned) return [];
    const single = this.normalise(cleaned);
    if (single === cleaned) return [cleaned];

    // Reserve space for "[99/99] " prefix when multi-part
    const reserve = 8;
    const limit = Math.max(16, this.maxChars - reserve);
    const rawChunks = [];
    let rest = cleaned;

    while (rest.length > 0) {
      const restChars = Array.from(rest);
      const restLines = rest.split('\n');
      if (restChars.length <= limit && restLines.length <= this.maxLines) {
        rawChunks.push(rest);
        break;
      }

      // Build up to maxLines & limit code points
      let takeLen = Math.min(restChars.length, limit);
      let slice = restChars.slice(0, takeLen).join('');
      const sliceLines = slice.split('\n');
      if (sliceLines.length > this.maxLines) {
        slice = sliceLines.slice(0, this.maxLines).join('\n');
        takeLen = Array.from(slice).length;
      } else if (takeLen < restChars.length) {
        // Look for a natural break in the last 35% of the slice
        const minBreak = Math.floor(takeLen * 0.65);
        const sliceArr = Array.from(slice);
        let bestBreak = -1;
        for (let i = sliceArr.length - 1; i >= minBreak; i--) {
          if (/[\n。！？!?；;，,\s]/.test(sliceArr[i])) {
            bestBreak = i + 1;
            break;
          }
        }
        if (bestBreak > 0) {
          slice = sliceArr.slice(0, bestBreak).join('');
          takeLen = bestBreak;
        }
      }

      rawChunks.push(slice.trimEnd());
      rest = restChars.slice(takeLen).join('').replace(/^\n+/, '').trimStart();
    }

    if (rawChunks.length <= 1) return rawChunks;
    return rawChunks.map((chunk, idx) =>
      this.normalise(`[${idx + 1}/${rawChunks.length}] ${chunk}`)
    );
  }

  _sendPacket(buffer) {
    return new Promise((resolve, reject) => {
      if (!this.socket) return reject(new Error('chatbox socket is not open'));
      this.socket.send(buffer, this.port, this.host, (err) => (err ? reject(err) : resolve()));
    });
  }

  _enqueue(task) {
    const res = this._queue.then(task, task);
    this._queue = res.catch(() => {});
    return res;
  }

  /**
   * Low-level single-frame send with rate-limit enforcement.
   * Allows empty string when `allowEmpty` is true (used by clear()).
   */
  _sendSingle(body, { sendNow = true, sfx = true, allowEmpty = false, silent = false } = {}) {
    if (!allowEmpty && !body.trim()) {
      return Promise.reject(new Error('refusing to send empty text'));
    }

    return this._enqueue(async () => {
      const wait = this.lastSentAt + this.minIntervalMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));

      const packet = buildMessage('/chatbox/input', [body, !!sendNow, !!sfx]);
      await this._sendPacket(packet);

      this.lastSentAt = Date.now();
      if (allowEmpty && body === '') {
        this.stats.cleared++;
        this.lastText = '';
      } else {
        this.stats.sent++;
        this.lastText = body;
      }
      this.lastSentTimestamp = this.lastSentAt;

      // Clear local typing state when a real message or clear is transmitted
      if (this.typingOn) {
        this._clearTypingTimer();
        this.typingOn = false;
      }

      const info = {
        text: body,
        bytes: packet.length,
        sendNow: !!sendNow,
        sfx: !!sfx,
        silent,
      };
      if (!silent) {
        this.emit(body === '' ? 'cleared' : 'sent', info);
      }
      this._emitState();
      return info;
    });
  }

  /**
   * Send text to the Chatbox.
   * Options:
   *   - sendNow (default true)
   *   - sfx     (default true)
   *   - split   (default false): auto-split >144 chars / >9 lines into sequential frames
   *   - sticky  (default false): keep refreshing silently until stopped or cleared
   */
  async send(text, opts = {}) {
    const sendNow = opts.sendNow ?? true;
    const sfx = opts.sfx ?? true;
    const split = !!opts.split;
    const sticky = !!opts.sticky;

    // Cancel any running multi-chunk sequence or previous sticky loop
    this._chunkGen++;
    const gen = this._chunkGen;
    this.stopSticky({ emit: false });
    this.chunkProgress = null;

    const cleaned = this.clean(text);
    if (!cleaned.trim()) {
      throw new Error('refusing to send empty text');
    }

    if (sticky) {
      const body = this.normalise(cleaned);
      const first = await this._sendSingle(body, { sendNow, sfx });
      const intervalMs = Math.max(3000, Number(opts.stickyIntervalMs) || this.stickyIntervalMs);
      const timer = setInterval(() => {
        if (!this.sticky || this.sticky.text !== body) return;
        this._sendSingle(body, { sendNow: true, sfx: false, silent: true }).catch(() => {});
      }, intervalMs);
      if (timer.unref) timer.unref();
      this.sticky = { text: body, intervalMs, timer };
      this._emitState();
      return { ...first, chunks: 1, sticky: true };
    }

    const chunks = split ? this.splitChunks(cleaned) : [this.normalise(cleaned)];
    if (chunks.length === 1) {
      const r = await this._sendSingle(chunks[0], { sendNow, sfx });
      return { ...r, chunks: 1, sticky: false };
    }

    // Multi-chunk dispatch: send chunk 1 immediately, schedule remaining chunks asynchronously
    this.chunkProgress = { current: 1, total: chunks.length };
    this._emitState();
    const first = await this._sendSingle(chunks[0], { sendNow, sfx });

    const remaining = chunks.slice(1);
    const delayMs = Math.max(this.minIntervalMs, Number(opts.chunkIntervalMs) || this.chunkIntervalMs);
    (async () => {
      for (let i = 0; i < remaining.length; i++) {
        await new Promise((r) => setTimeout(r, delayMs));
        if (this._chunkGen !== gen) return; // cancelled by newer send or clear
        this.chunkProgress = { current: i + 2, total: chunks.length };
        this._emitState();
        try {
          await this._sendSingle(remaining[i], { sendNow, sfx: false });
        } catch {
          break;
        }
      }
      if (this._chunkGen === gen) {
        this.chunkProgress = null;
        this._emitState();
      }
    })();

    return { ...first, chunks: chunks.length, allChunks: chunks, sticky: false };
  }

  /** Immediately clear the VRChat Chatbox bubble (silent, cancels sticky & pending chunks). */
  async clear() {
    this._chunkGen++;
    this.chunkProgress = null;
    this.stopSticky({ emit: false });
    if (this.typingOn) {
      await this.setTyping(false).catch(() => {});
    }
    return this._sendSingle('', { sendNow: true, sfx: false, allowEmpty: true });
  }

  /** Stop sticky keep-alive loop without forcing an immediate clear. */
  stopSticky({ emit = true } = {}) {
    if (!this.sticky) return false;
    this._clearStickyTimer();
    this.sticky = null;
    if (emit) this._emitState();
    return true;
  }

  /**
   * Toggle the "..." typing indicator.
   * Unlike v1, repeated setTyping(true) ALWAYS renews the auto-off timer so
   * continuous typing never drops the indicator prematurely.
   */
  async setTyping(on) {
    const want = !!on;

    if (want) {
      // Always renew hold timer
      this._clearTypingTimer();
      this.typingTimer = setTimeout(() => {
        this.setTyping(false).catch(() => {});
      }, this.typingHoldMs);
      if (this.typingTimer.unref) this.typingTimer.unref();

      // Send OSC packet (even if already on, VRChat benefits from periodic keep-alive)
      const packet = buildMessage('/chatbox/typing', [true]);
      await this._sendPacket(packet);
      const changed = !this.typingOn;
      this.typingOn = true;
      if (changed) this._emitState();
      return true;
    }

    this._clearTypingTimer();
    if (!this.typingOn) return false;
    const packet = buildMessage('/chatbox/typing', [false]);
    await this._sendPacket(packet);
    this.typingOn = false;
    this._emitState();
    return false;
  }
}

module.exports = { Chatbox };
