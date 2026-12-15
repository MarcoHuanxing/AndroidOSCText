'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const qrcode = require('../src/qrcode');

describe('Zero-dependency QR Code generator', () => {
  it('generates valid QR matrix for pairing URLs with finder patterns', () => {
    const url = 'http://192.168.1.57:7712/?token=9d3d034122b5d63e39b99e80d68b93de';
    const qr = qrcode.encode(url);
    assert.ok(qr.version >= 1 && qr.version <= 10);
    assert.equal(qr.size, qr.version * 4 + 17);
    assert.equal(qr.modules.length, qr.size);

    // Top-left 7x7 finder outer border must be dark (1)
    for (let i = 0; i < 7; i++) {
      assert.equal(qr.modules[0][i], 1);
      assert.equal(qr.modules[6][i], 1);
      assert.equal(qr.modules[i][0], 1);
      assert.equal(qr.modules[i][6], 1);
    }
    // Dark module at (4*version + 9, 8)
    assert.equal(qr.modules[qr.size - 8][8], 1);
  });

  it('renders crisp SVG and compact terminal output', () => {
    const url = 'aost://pair?host=192.168.1.57&port=7712&token=abcdef0123456789';
    const svg = qrcode.renderSvg(url);
    assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'));
    assert.ok(svg.includes('<path d="M'));

    const term = qrcode.renderTerminal(url);
    const lines = term.split('\n');
    assert.ok(lines.length > 10);
    assert.ok(/[█▀▄ ]/.test(term));
  });
});
