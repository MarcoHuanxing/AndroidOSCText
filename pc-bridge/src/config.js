'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DEFAULT_PRESETS = [
  '等一下马上来',
  '宿舍不方便说话，打字交流~',
  'AFK 暂离一下',
  '麦克风静音中',
  '哈哈哈',
  '收到！',
];

const DEFAULTS = {
  // --- VRChat / OSC ---
  oscHost: '127.0.0.1',
  oscPort: 9000,

  // --- HTTP & WebSocket server ---
  httpHost: '0.0.0.0',
  httpPort: 7712,
  discoveryPort: 7713,
  enableDiscovery: true,
  token: '',
  requireToken: true,

  // --- Chatbox behaviour ---
  maxChars: 144,
  maxLines: 9,
  sendNow: true,
  sfx: true,
  // Minimum gap between outgoing OSC chatbox messages.
  minIntervalMs: 1100,
  // Delay between auto-split chunks of a long message.
  chunkIntervalMs: 3200,
  // How long the "..." typing indicator stays alive after the last keystroke.
  typingHoldMs: 4000,
  // Silent keep-alive refresh interval for Sticky / AFK mode.
  stickyIntervalMs: 12000,
  // Minimum interval between live-stream OSC refreshes (clamped >= minIntervalMs).
  streamIntervalMs: 1200,
  // Suffix appended while live streaming is active (removed on commit; "" to disable).
  streamSuffix: '...',
  // Auto-finalize silently after idle ms (0 to disable).
  streamIdleMs: 8000,

  // --- History & Presets ---
  historySize: 200,
  presets: DEFAULT_PRESETS,
};

function isSeaMode() {
  try {
    const sea = require('node:sea');
    return typeof sea.isSea === 'function' && sea.isSea() === true;
  } catch {
    return false;
  }
}

function resolveConfigFile() {
  const fromEnv = process.env.AOST_CONFIG;
  if (fromEnv && String(fromEnv).trim()) return path.resolve(String(fromEnv).trim());
  if (isSeaMode()) return path.join(path.dirname(process.execPath), 'config.json');
  return path.join(__dirname, '..', 'config.json');
}

const CONFIG_FILE = resolveConfigFile();

const VIRTUAL_IFACE_RE = /(vethernet|wsl|vmware|virtualbox|vbox|hyper-v|docker|br-|virbr|tailscale|zerotier|tun|tap|wg|nordlynx|clash|mihomo|sing-box|loopback|npcap)/i;

function scoreInterface(name, address) {
  let score = 0;
  if (VIRTUAL_IFACE_RE.test(name)) score -= 100;
  if (/^(192\.168\.)/.test(address)) score += 30;
  else if (/^(10\.)/.test(address)) score += 20;
  else if (/^(172\.(1[6-9]|2\d|3[01])\.)/.test(address)) score += 5;
  else if (/^(169\.254\.)/.test(address)) score -= 200; // link-local APIPA
  if (/(wi-?fi|wlan|wireless|以太网|ethernet|en0|eth0)/i.test(name)) score += 25;
  return score;
}

/**
 * Enumerate non-loopback IPv4 addresses sorted with physical LAN adapters first
 * and virtual adapters (WSL / VMware / VPN / Hyper-V) last.
 */
function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.')) continue;
      out.push({
        iface: name,
        address: info.address,
        cidr: info.cidr,
        virtual: VIRTUAL_IFACE_RE.test(name),
        score: scoreInterface(name, info.address),
      });
    }
  }
  out.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  return out;
}

function randomToken() {
  return crypto.randomBytes(16).toString('hex');
}

function persistConfig(filePath, patch) {
  let current = {};
  if (fs.existsSync(filePath)) {
    try {
      current = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      current = {};
    }
  }
  const merged = { ...current, ...patch };
  fs.writeFileSync(filePath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  return merged;
}

function loadConfig(overrides = {}, configPath = CONFIG_FILE) {
  let fileCfg = {};
  if (fs.existsSync(configPath)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      throw new Error('config.json is not valid JSON: ' + err.message);
    }
  }

  const cfg = {
    ...DEFAULTS,
    ...fileCfg,
    ...overrides,
    presets: Array.isArray(overrides.presets)
      ? overrides.presets
      : Array.isArray(fileCfg.presets)
        ? fileCfg.presets
        : [...DEFAULT_PRESETS],
    _configPath: configPath,
  };

  if (process.env.AOST_PORT) cfg.httpPort = Number(process.env.AOST_PORT);
  if (process.env.AOST_DISCOVERY_PORT) cfg.discoveryPort = Number(process.env.AOST_DISCOVERY_PORT);
  if (process.env.AOST_OSC_PORT) cfg.oscPort = Number(process.env.AOST_OSC_PORT);
  if (process.env.AOST_OSC_HOST) cfg.oscHost = process.env.AOST_OSC_HOST;
  if (process.env.AOST_TOKEN) cfg.token = process.env.AOST_TOKEN;

  if (!cfg.token) {
    cfg.token = randomToken();
    try {
      persistConfig(configPath, { token: cfg.token });
    } catch (err) {
      console.warn('[config] could not persist token:', err.message);
    }
  }

  return cfg;
}

module.exports = {
  loadConfig,
  persistConfig,
  lanAddresses,
  randomToken,
  DEFAULTS,
  DEFAULT_PRESETS,
  CONFIG_FILE,
  isSeaMode,
  resolveConfigFile,
};
