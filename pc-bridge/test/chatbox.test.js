'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('dgram');
const { Chatbox } = require('../src/chatbox');
const { parse } = require('../src/osc');

async function createMockVrchat() {
  const sock = dgram.createSocket('udp4');
  const received = [];
  sock.on('message', (msg) => received.push(parse(msg)));
  await new Promise((resolve) => sock.bind(0, '127.0.0.1', resolve));
  const port = sock.address().port;
  return {
    port,
    received,
    close: () => new Promise((resolve) => sock.close(resolve)),
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('Chatbox OSC state machine', () => {
  it('honours sfx=false and sendNow=false in actual UDP OSC packets', async () => {
    const mock = await createMockVrchat();
    const cb = new Chatbox({ host: '127.0.0.1', port: mock.port, minIntervalMs: 10 });
    await cb.open();
    try {
      await cb.send('带提示音', { sendNow: true, sfx: true });
      await cb.send('静音消息', { sendNow: true, sfx: false });
      await cb.send('只填不发', { sendNow: false, sfx: false });
      await wait(40);

      assert.equal(mock.received.length, 3);
      assert.deepEqual(mock.received[0], { address: '/chatbox/input', typeTags: 'sTT', args: ['带提示音', true, true] });
      assert.deepEqual(mock.received[1], { address: '/chatbox/input', typeTags: 'sTF', args: ['静音消息', true, false] });
      assert.deepEqual(mock.received[2], { address: '/chatbox/input', typeTags: 'sFF', args: ['只填不发', false, false] });
    } finally {
      cb.close();
      await mock.close();
    }
  });

  it('clears Chatbox silently with empty string + sTF', async () => {
    const mock = await createMockVrchat();
    const cb = new Chatbox({ host: '127.0.0.1', port: mock.port, minIntervalMs: 10 });
    await cb.open();
    try {
      await cb.send('hello');
      await cb.clear();
      await wait(40);

      const last = mock.received[mock.received.length - 1];
      assert.deepEqual(last, { address: '/chatbox/input', typeTags: 'sTF', args: ['', true, false] });
      assert.equal(cb.getState().lastText, '');
    } finally {
      cb.close();
      await mock.close();
    }
  });

  it('renews typing hold timer on repeated setTyping(true) calls', async () => {
    const mock = await createMockVrchat();
    const cb = new Chatbox({ host: '127.0.0.1', port: mock.port, typingHoldMs: 120, minIntervalMs: 10 });
    await cb.open();
    try {
      await cb.setTyping(true);
      await wait(70);
      await cb.setTyping(true); // MUST renew timer (v1 bug dropped typing here)
      await wait(70);
      // 140ms > 120ms since first call, but only 70ms since renewal: MUST still be true!
      assert.equal(cb.getState().typing, true);
      await wait(90);
      assert.equal(cb.getState().typing, false);
    } finally {
      cb.close();
      await mock.close();
    }
  });

  it('splits long text by code points without breaking emoji and respects 9-line cap', () => {
    const cb = new Chatbox({ maxChars: 30, maxLines: 3 });
    const emojiStr = '😀'.repeat(40);
    const chunks = cb.splitChunks(emojiStr);
    assert.ok(chunks.length >= 2);
    for (const c of chunks) {
      assert.ok(Array.from(c).length <= 30);
      // Ensure no lone UTF-16 surrogates
      assert.ok(!/[\uD800-\uDFFF]/.test(c.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')));
    }

    const manyLines = Array.from({ length: 10 }, (_, i) => '行' + (i + 1)).join('\n');
    const lineChunks = cb.splitChunks(manyLines);
    assert.ok(lineChunks.length >= 4);
    for (const c of lineChunks) {
      assert.ok(c.split('\n').length <= 3);
    }
  });

  it('cancels pending multi-chunk sequence when clear() is called', async () => {
    const mock = await createMockVrchat();
    const cb = new Chatbox({ host: '127.0.0.1', port: mock.port, maxChars: 24, minIntervalMs: 10, chunkIntervalMs: 120 });
    await cb.open();
    try {
      const r = await cb.send('这是一段很长很长很长需要被分段发送的测试消息内容用来验证取消逻辑', { split: true });
      assert.ok(r.chunks >= 2);
      await cb.clear();
      await wait(250);
      // Only chunk 1 + clear packet should have arrived; later chunks were cancelled!
      assert.equal(mock.received.length, 2);
      assert.equal(mock.received[1].args[0], '');
    } finally {
      cb.close();
      await mock.close();
    }
  });
});
