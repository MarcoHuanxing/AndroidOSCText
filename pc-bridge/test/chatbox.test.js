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

  it('formats live stream frames as emoji-safe rolling tail windows within char and line limits', () => {
    const cb = new Chatbox({ maxChars: 20, maxLines: 3, streamSuffix: '...' });

    // Short text appends suffix without leading ellipsis
    assert.equal(cb.formatStreamFrame('你好世界'), '你好世界...');
    assert.equal(cb.formatStreamFrame('你好世界', { suffix: '' }), '你好世界');

    // Overlong emoji string keeps tail without breaking surrogate pairs
    const emojiStream = cb.formatStreamFrame('😀'.repeat(30));
    assert.ok(emojiStream.startsWith('...'));
    assert.ok(emojiStream.endsWith('...'));
    assert.ok(Array.from(emojiStream).length <= 20);
    assert.ok(!/[\uD800-\uDFFF]/.test(emojiStream.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')));

    // Overlong multi-line string keeps last maxLines lines
    const linesStream = cb.formatStreamFrame('L1\nL2\nL3\nL4\nL5');
    assert.ok(linesStream.split('\n').length <= 3);
    assert.ok(linesStream.includes('L5'));
    assert.ok(!linesStream.includes('L1'));
  });

  it('coalesces rapid streamUpdate calls (latest-wins, silent) and commits cleanly via streamEnd', async () => {
    const mock = await createMockVrchat();
    const cb = new Chatbox({
      host: '127.0.0.1',
      port: mock.port,
      minIntervalMs: 10,
      streamIntervalMs: 50,
      streamIdleMs: 0,
    });
    await cb.open();
    try {
      await cb.streamUpdate('你', { streamId: 's1' });
      // Rapid updates within the 50ms window must coalesce to only the latest text
      await cb.streamUpdate('你好', { streamId: 's1' });
      await cb.streamUpdate('你好世', { streamId: 's1' });
      await cb.streamUpdate('你好世界', { streamId: 's1' });

      await wait(90);
      assert.equal(mock.received.length, 2);
      assert.deepEqual(mock.received[0], { address: '/chatbox/input', typeTags: 'sTF', args: ['你...', true, false] });
      assert.deepEqual(mock.received[1], { address: '/chatbox/input', typeTags: 'sTF', args: ['你好世界...', true, false] });
      assert.equal(cb.getState().stream.active, true);

      // Finalize: strips "..." suffix and plays notification SFX
      const endRes = await cb.streamEnd('你好世界！', { streamId: 's1', sfx: true });
      await wait(30);
      assert.equal(endRes.committed, true);
      assert.equal(cb.getState().stream.active, false);
      assert.equal(mock.received.length, 3);
      assert.deepEqual(mock.received[2], { address: '/chatbox/input', typeTags: 'sTT', args: ['你好世界！', true, true] });

      // Late out-of-order update for the closed streamId must be ignored
      const stale = await cb.streamUpdate('你好', { streamId: 's1' });
      await wait(70);
      assert.equal(stale.skipped, true);
      assert.equal(cb.getState().stream.active, false);
      assert.equal(mock.received.length, 3);
    } finally {
      cb.close();
      await mock.close();
    }
  });

  it('silently clears chatbox when live stream text is emptied and auto-finalizes after idle', async () => {
    const mock = await createMockVrchat();
    const cb = new Chatbox({
      host: '127.0.0.1',
      port: mock.port,
      minIntervalMs: 10,
      streamIntervalMs: 20,
      streamIdleMs: 90,
    });
    await cb.open();
    try {
      await cb.streamUpdate('临时输入', { streamId: 's2' });
      await wait(30);
      assert.equal(mock.received[0].args[0], '临时输入...');

      // Emptying input clears chatbox silently
      const cleared = await cb.streamUpdate('', { streamId: 's2' });
      await wait(30);
      assert.equal(cleared.cleared, true);
      assert.equal(cb.getState().stream.active, false);
      assert.deepEqual(mock.received[1], { address: '/chatbox/input', typeTags: 'sTF', args: ['', true, false] });

      // Idle timeout silently removes trailing suffix without disturbing draft
      await cb.streamUpdate('停顿一下', { streamId: 's3' });
      await wait(30);
      assert.equal(mock.received[2].args[0], '停顿一下...');
      await wait(120);
      assert.equal(cb.getState().stream.active, false);
      assert.deepEqual(mock.received[3], { address: '/chatbox/input', typeTags: 'sTF', args: ['停顿一下', true, false] });
    } finally {
      cb.close();
      await mock.close();
    }
  });

  it('supports streamCancel with finalizeSilent to strip streaming suffix cleanly', async () => {
    const mock = await createMockVrchat();
    const cb = new Chatbox({
      host: '127.0.0.1',
      port: mock.port,
      minIntervalMs: 10,
      streamIntervalMs: 20,
      streamIdleMs: 0,
    });
    await cb.open();
    try {
      await cb.streamUpdate('半句话', { streamId: 's4' });
      await wait(30);
      const res = await cb.streamCancel({ streamId: 's4', finalizeSilent: true });
      await wait(30);
      assert.equal(res.cancelled, true);
      assert.equal(res.finalized, true);
      assert.equal(cb.getState().stream.active, false);
      assert.deepEqual(mock.received[mock.received.length - 1], {
        address: '/chatbox/input',
        typeTags: 'sTF',
        args: ['半句话', true, false],
      });
    } finally {
      cb.close();
      await mock.close();
    }
  });
});
