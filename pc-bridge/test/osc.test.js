'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { build, buildMessage, parse } = require('../src/osc');

describe('OSC 1.0/1.1 encoder & decoder', () => {
  it('encodes /chatbox/input boolean flags into exact T/F type tags', () => {
    const pTT = buildMessage('/chatbox/input', ['hello', true, true]);
    const pTF = buildMessage('/chatbox/input', ['hello', true, false]);
    const pFT = buildMessage('/chatbox/input', ['hello', false, true]);
    const pFF = buildMessage('/chatbox/input', ['hello', false, false]);

    assert.deepEqual(parse(pTT), { address: '/chatbox/input', typeTags: 'sTT', args: ['hello', true, true] });
    assert.deepEqual(parse(pTF), { address: '/chatbox/input', typeTags: 'sTF', args: ['hello', true, false] });
    assert.deepEqual(parse(pFT), { address: '/chatbox/input', typeTags: 'sFT', args: ['hello', false, true] });
    assert.deepEqual(parse(pFF), { address: '/chatbox/input', typeTags: 'sFF', args: ['hello', false, false] });

    // T/F tags carry zero payload bytes: all 4 packets must have identical length & 4-byte alignment
    assert.equal(pTT.length % 4, 0);
    assert.equal(pTT.length, pTF.length);
    assert.equal(pTT.length, pFF.length);
  });

  it('round-trips CJK, emoji, and empty strings cleanly', () => {
    for (const text of ['', '你好 VRChat 🎉✨', 'a', 'abcd']) {
      const pkt = buildMessage('/chatbox/input', [text, true, false]);
      assert.equal(pkt.length % 4, 0);
      const decoded = parse(pkt);
      assert.equal(decoded.args[0], text);
      assert.equal(decoded.args[1], true);
      assert.equal(decoded.args[2], false);
    }
  });

  it('encodes /chatbox/typing T and F packets', () => {
    assert.deepEqual(parse(buildMessage('/chatbox/typing', [true])), {
      address: '/chatbox/typing',
      typeTags: 'T',
      args: [true],
    });
    assert.deepEqual(parse(buildMessage('/chatbox/typing', [false])), {
      address: '/chatbox/typing',
      typeTags: 'F',
      args: [false],
    });
  });

  it('rejects invalid OSC address or unknown type tag', () => {
    assert.throws(() => build('no-slash', 's', ['x']));
    assert.throws(() => build('/ok', 'z', []));
  });
});
