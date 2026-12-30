#!/usr/bin/env node
'use strict';
/**
 * AndroidOSCText v2 — PC bridge entrypoint.
 *
 * Phone (LAN HTTP + WebSocket) --> PC Bridge --> VRChat OSC Chatbox (UDP 9000)
 */

const os = require('os');
const { loadConfig, lanAddresses, CONFIG_FILE, isSeaMode } = require('./config');
const { Chatbox } = require('./chatbox');
const { createServer } = require('./server');
const { createDiscoveryResponder } = require('./discovery');
const qrcode = require('./qrcode');
const { version: VERSION } = require('../package.json');

const WINDOW_TITLE = 'AndroidOSCText v' + VERSION + ' · VRChat Chatbox 桥接';

const USAGE = [
  'AndroidOSCText PC 桥接 v' + VERSION,
  '',
  '用法:',
  '  aost-bridge                     启动桥接服务并打印扫码配对二维码',
  '  aost-bridge --say <文本>        直发单条 OSC 消息后退出（不占 HTTP 端口，可与主程序并行）',
  '  aost-bridge --say-silent <文本> 静音直发单条 OSC 消息（sfx=false）',
  '  aost-bridge --clear             静默清空 VRChat Chatbox 后退出',
  '  aost-bridge --no-qr             启动时不打印终端二维码',
  '  aost-bridge --version           打印版本号后退出',
  '  aost-bridge --help              打印帮助后退出',
  '',
  '环境变量: AOST_CONFIG / AOST_PORT / AOST_DISCOVERY_PORT / AOST_OSC_HOST / AOST_OSC_PORT / AOST_TOKEN',
].join('\n');

function banner(cfg, showQr) {
  const addrs = lanAddresses();
  const primary = addrs[0] ? addrs[0].address : null;
  const line = '='.repeat(66);

  console.log(line);
  console.log('  AndroidOSCText v' + VERSION + '  ·  手机 -> VRChat Chatbox 桥接');
  console.log(line);
  console.log('  运行方式    : ' + (isSeaMode() ? '单文件 exe（免安装 Node）' : '源码 (node src/index.js)'));
  console.log('  本机名      : ' + os.hostname());
  console.log('  OSC 目标    : ' + cfg.oscHost + ':' + cfg.oscPort + '  (VRChat)');
  console.log('  服务监听    : HTTP/WS ' + cfg.httpHost + ':' + cfg.httpPort);
  console.log('  配置文件    : ' + CONFIG_FILE);
  console.log('');
  console.log('  电脑端访问  : http://127.0.0.1:' + cfg.httpPort + '  （含网页二维码切换）');
  if (addrs.length === 0) {
    console.log('  局域网地址  : (未检测到局域网 IPv4 地址)');
  } else {
    console.log('  手机端地址（已优先排序物理网卡）：');
    for (const a of addrs) {
      const tag = a.virtual ? ' · 虚拟网卡' : '';
      console.log('    http://' + a.address + ':' + cfg.httpPort + '    [' + a.iface + tag + ']');
    }
  }
  console.log('');
  console.log('  访问令牌    : ' + cfg.token);
  console.log('  限制参数    : ' + cfg.maxChars + ' 字符 / ' + cfg.maxLines + ' 行 / 最小间隔 ' + cfg.minIntervalMs + 'ms');

  if (showQr && primary) {
    const pairUrl = 'http://' + primary + ':' + cfg.httpPort + '/' + (cfg.requireToken ? '?token=' + encodeURIComponent(cfg.token) : '');
    console.log('');
    console.log('  📱 手机相机扫码即连（免输令牌，对应 ' + primary + '）：');
    console.log('');
    try {
      const qrArt = qrcode.renderTerminal(pairUrl, { quiet: 2, invert: true });
      for (const row of qrArt.split('\n')) console.log('    ' + row);
    } catch (err) {
      console.log('    (二维码生成失败: ' + err.message + ')');
    }
  }
  console.log('');
  console.log(line);
}

/** One-shot CLI direct OSC commands: NEVER bind HTTP 7712 or UDP 7713! */
async function runOneShot(cfg, args) {
  const chatbox = new Chatbox({
    host: cfg.oscHost,
    port: cfg.oscPort,
    maxChars: cfg.maxChars,
    maxLines: cfg.maxLines,
    minIntervalMs: 0,
  });
  await chatbox.open();
  try {
    if (args.includes('--clear')) {
      const r = await chatbox.clear();
      console.log('[clear] sent ' + r.bytes + ' bytes to ' + cfg.oscHost + ':' + cfg.oscPort);
      return;
    }
    const silentIdx = args.indexOf('--say-silent');
    const sayIdx = silentIdx !== -1 ? silentIdx : args.indexOf('--say');
    const sfx = silentIdx === -1;
    const text = args.slice(sayIdx + 1).join(' ');
    const r = await chatbox.send(text, { sfx, sendNow: true });
    console.log('[say] sent ' + r.bytes + ' bytes (sfx=' + r.sfx + '): ' + r.text);
  } finally {
    chatbox.close();
  }
}

async function main(args = userArgs()) {
  const cfg = loadConfig();

  // Direct CLI commands skip HTTP/discovery server startup completely
  if (args.includes('--say') || args.includes('--say-silent') || args.includes('--clear')) {
    await runOneShot(cfg, args);
    return;
  }

  const chatbox = new Chatbox({
    host: cfg.oscHost,
    port: cfg.oscPort,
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
  chatbox.on('error', (err) => console.error('[osc] socket error:', err.message));
  await chatbox.open();

  const { server } = createServer(cfg, chatbox);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.httpPort, cfg.httpHost, resolve);
  });

  let discovery = null;
  if (cfg.enableDiscovery !== false) {
    try {
      discovery = createDiscoveryResponder(cfg);
    } catch (err) {
      console.warn('[discovery] 启动失败（不影响正常使用）:', err.message);
    }
  }

  banner(cfg, !args.includes('--no-qr'));

  const shutdown = (signal) => {
    console.log('');
    console.log('[' + signal + '] 正在关闭...');
    chatbox.close();
    if (discovery) discovery.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

function userArgs(argv = process.argv) {
  return argv.slice(2);
}

if (require.main === module) {
  const args = userArgs();
  if (args.includes('--version') || args.includes('-v')) {
    console.log(VERSION);
  } else if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
  } else {
    try {
      process.title = WINDOW_TITLE;
    } catch { /* cosmetic */ }
    main(args).catch((err) => {
      console.error('[fatal]', err.message);
      process.exit(1);
    });
  }
}

module.exports = { main, runOneShot, VERSION, USAGE };
