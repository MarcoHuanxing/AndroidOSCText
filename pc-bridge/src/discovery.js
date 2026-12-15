'use strict';
/**
 * LAN auto-discovery responder over UDP broadcast (default UDP 7713).
 *
 * Replies with ranked LAN IPv4 addresses so mobile clients can automatically
 * skip unreachable virtual adapters (WSL / VMware / VPN) and pick a working IP.
 */
const dgram = require('dgram');
const os = require('os');
const { lanAddresses } = require('./config');

const DISCOVERY_PORT = 7713;
const MAGIC = 'AOST-DISCOVER';

function createDiscoveryResponder(cfg, log = console) {
  const port = cfg.discoveryPort || DISCOVERY_PORT;
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  socket.on('error', (err) => {
    log.warn('[discovery] socket error:', err.message);
    try { socket.close(); } catch { /* ignore */ }
  });

  socket.on('message', (msg, rinfo) => {
    let probe;
    try {
      probe = JSON.parse(msg.toString('utf8'));
    } catch {
      return;
    }
    if (!probe || probe.aost !== MAGIC) return;

    const ranked = lanAddresses().map((a) => a.address);
    const reply = Buffer.from(JSON.stringify({
      aost: MAGIC,
      name: 'AndroidOSCText',
      version: require('../package.json').version,
      port: cfg.httpPort,
      host: os.hostname(),
      addresses: ranked,
      requiresToken: cfg.requireToken,
    }), 'utf8');

    socket.send(reply, rinfo.port, rinfo.address, (err) => {
      if (err) log.warn('[discovery] reply failed:', err.message);
    });
  });

  socket.bind(port, () => {
    try {
      socket.setBroadcast(true);
      log.log('[discovery] 正在监听 UDP ' + port + '（手机可自动发现本机）');
    } catch (err) {
      log.warn('[discovery] 无法开启广播:', err.message);
    }
  });

  return {
    port,
    close() {
      try { socket.close(); } catch { /* ignore */ }
    },
  };
}

module.exports = { createDiscoveryResponder, DISCOVERY_PORT, MAGIC };
