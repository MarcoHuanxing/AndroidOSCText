'use strict';
/**
 * Mobile-first PWA Web UI served at "/".
 *
 * Features:
 *   - Real WebSocket bidirectional sync (+ HTTP fallback)
 *   - Verified token auth (no fake "connected" badge)
 *   - Auto-typing indicator while typing (toggleable)
 *   - Sound SFX switch, auto-split long text switch, sticky keep-alive switch
 *   - One-tap Clear Chatbox button
 *   - Customizable Quick Phrases synced across PC & phones
 *   - Clickable History (tap to fill, icon to resend immediately)
 *   - Pairing QR Code modal (for desktop localhost / authenticated clients)
 */
function render(cfg, opts = {}) {
  const MAX = cfg.maxChars;
  const MAXLINES = cfg.maxLines;
  const isLocal = !!opts.isLocal;
  const initialTokenJson = isLocal && cfg.requireToken ? JSON.stringify(cfg.token) : '""';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0d1017">
<meta name="apple-mobile-web-app-capable" content="yes">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<title>AndroidOSCText</title>
<style>
  :root {
    --bg: #0d1017; --card: #151923; --card2: #1c2230; --line: #272f40;
    --fg: #eef1f7; --dim: #8b95aa; --accent: #4c8dff; --accent2: #3b76e5;
    --ok: #3fb950; --warn: #e3b341; --err: #f85149; --purple: #a371f7;
    --stream: #2dd4bf;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body { height: 100%; margin: 0; background: var(--bg); color: var(--fg); }
  body {
    font: 15px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    padding: max(10px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom));
    max-width: 680px; margin: 0 auto; display: flex; flex-direction: column; gap: 10px;
  }
  .topbar { display: flex; align-items: center; gap: 8px; }
  .brand { font-size: 17px; font-weight: 700; letter-spacing: .2px; }
  .badge {
    font-size: 12px; padding: 3px 9px; border-radius: 999px; background: var(--card2);
    color: var(--dim); display: inline-flex; align-items: center; gap: 5px;
  }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dim); }
  .badge.ok { color: var(--ok); } .badge.ok .dot { background: var(--ok); }
  .badge.warn { color: var(--warn); } .badge.warn .dot { background: var(--warn); }
  .badge.err { color: var(--err); } .badge.err .dot { background: var(--err); }
  .spacer { flex: 1; }
  .icon-btn {
    background: var(--card2); color: var(--fg); border: 1px solid var(--line);
    border-radius: 10px; padding: 6px 10px; font-size: 13px; cursor: pointer;
  }
  .icon-btn:active { opacity: .75; }

  .card {
    background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 12px;
  }
  .sticky-bar {
    display: none; align-items: center; gap: 8px; background: rgba(163,113,247,.14);
    border: 1px solid rgba(163,113,247,.45); border-radius: 12px; padding: 8px 12px; font-size: 13px;
  }
  .sticky-bar.show { display: flex; }
  .sticky-text { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #e2d4ff; }

  .chunk-bar {
    display: none; align-items: center; gap: 8px; background: rgba(76,141,255,.14);
    border: 1px solid rgba(76,141,255,.45); border-radius: 12px; padding: 7px 12px; font-size: 12px; color: #b7d2ff;
  }
  .chunk-bar.show { display: flex; }

  .stream-bar {
    display: none; align-items: center; gap: 8px; background: rgba(45,212,191,.12);
    border: 1px solid rgba(45,212,191,.42); border-radius: 12px; padding: 8px 12px; font-size: 13px; color: #99f6e4;
  }
  .stream-bar.show { display: flex; }
  .stream-text { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #ccfbf1; }

  .presets-wrap { display: flex; gap: 6px; overflow-x: auto; padding-bottom: 2px; scrollbar-width: none; }
  .presets-wrap::-webkit-scrollbar { display: none; }
  .chip {
    flex: 0 0 auto; background: var(--card2); border: 1px solid var(--line); color: var(--fg);
    border-radius: 999px; padding: 6px 12px; font-size: 13px; cursor: pointer; white-space: nowrap;
  }
  .chip:active { background: #263046; }
  .chip.add { color: var(--accent); border-style: dashed; }

  textarea {
    width: 100%; min-height: 104px; max-height: 220px; resize: vertical;
    background: #0a0d13; color: var(--fg); border: 1px solid var(--line);
    border-radius: 12px; padding: 11px 12px; font: 16px/1.45 inherit; outline: none;
  }
  textarea:focus { border-color: var(--accent); }
  textarea.streaming { border-color: rgba(45,212,191,.6); box-shadow: 0 0 0 2px rgba(45,212,191,.12); }
  textarea.streaming:focus { border-color: var(--stream); }
  .meta { display: flex; justify-content: space-between; align-items: center; margin-top: 6px; font-size: 12px; color: var(--dim); }
  .meta .over { color: var(--err); font-weight: 600; }
  .meta .split-hint { color: var(--warn); }
  .meta .stream-hint { color: var(--stream); }

  .toggles { display: flex; flex-wrap: wrap; gap: 8px 14px; margin-top: 10px; font-size: 13px; color: var(--dim); }
  .toggles label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; user-select: none; }
  .toggles input[type=checkbox] { accent-color: var(--accent); width: 16px; height: 16px; margin: 0; }

  .actions { display: flex; gap: 8px; margin-top: 12px; }
  button.btn {
    border: 0; border-radius: 11px; padding: 11px 16px; font: 600 15px/1 inherit;
    cursor: pointer; transition: opacity .15s;
  }
  button.btn:disabled { opacity: .4; cursor: default; }
  .btn-primary { background: var(--accent); color: #fff; flex: 1; }
  .btn-primary:active:not(:disabled) { background: var(--accent2); }
  .btn-danger { background: rgba(248,81,73,.16); color: #ff8e88; border: 1px solid rgba(248,81,73,.35); }
  .btn-ghost { background: var(--card2); color: var(--fg); border: 1px solid var(--line); }

  .row { display: flex; gap: 8px; align-items: center; }
  input[type=password], input[type=text], select {
    background: #0a0d13; color: var(--fg); border: 1px solid var(--line);
    border-radius: 10px; padding: 9px 10px; font: inherit; outline: none; flex: 1; min-width: 0;
  }
  input:focus, select:focus { border-color: var(--accent); }
  .hidden { display: none !important; }

  .hist-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
  .hist-title { font-size: 13px; font-weight: 600; color: var(--dim); }
  .hist-list { display: flex; flex-direction: column; gap: 6px; max-height: 32vh; overflow-y: auto; }
  .hist-item {
    display: flex; align-items: flex-start; gap: 8px; background: #10141d;
    border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; font-size: 13px;
  }
  .hist-body { flex: 1; white-space: pre-wrap; word-break: break-word; cursor: pointer; }
  .hist-time { font-size: 11px; color: var(--dim); margin-top: 2px; }
  .hist-resend {
    background: var(--card2); color: var(--accent); border: 0; border-radius: 8px;
    padding: 5px 9px; font-size: 12px; cursor: pointer; flex: 0 0 auto;
  }
  .empty-tip { text-align: center; color: var(--dim); font-size: 13px; padding: 14px 0; }

  .modal-bg {
    position: fixed; inset: 0; background: rgba(0,0,0,.72); display: none;
    align-items: center; justify-content: center; padding: 16px; z-index: 50;
  }
  .modal-bg.show { display: flex; }
  .modal {
    background: var(--card); border: 1px solid var(--line); border-radius: 16px;
    padding: 16px; width: 100%; max-width: 360px; display: flex; flex-direction: column; gap: 10px;
  }
  .qr-box { background: #fff; border-radius: 12px; padding: 10px; display: flex; justify-content: center; }
  .qr-box img { width: 220px; height: 220px; display: block; image-rendering: pixelated; }
  .toast {
    position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%);
    background: #1f2737; color: #fff; padding: 8px 16px; border-radius: 999px;
    font-size: 13px; border: 1px solid var(--line); opacity: 0; pointer-events: none;
    transition: opacity .2s; z-index: 60; max-width: 90vw; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .toast.show { opacity: 1; }
</style>
</head>
<body>
  <div class="topbar">
    <div class="brand">OSCText</div>
    <div class="badge" id="connBadge"><span class="dot"></span><span id="connText">连接中</span></div>
    <div class="spacer"></div>
    <button class="icon-btn" id="qrBtn" title="手机扫码配对">扫码</button>
    <button class="icon-btn" id="authToggleBtn" title="令牌设置">设置</button>
  </div>

  <div class="card hidden" id="authCard">
    <div class="row">
      <input type="password" id="tokenInput" placeholder="输入 PC 端访问令牌" autocomplete="off">
      <button class="btn btn-primary" style="flex:0 0 auto;padding:9px 14px" id="saveTokenBtn">验证并连接</button>
    </div>
    <div style="font-size:12px;color:var(--dim);margin-top:6px">
      提示：用手机相机扫描 PC 端二维码可直接免输令牌打开。
    </div>
  </div>

  <div class="sticky-bar" id="stickyBar">
    <span>📌 常驻中：</span>
    <span class="sticky-text" id="stickyText"></span>
    <button class="icon-btn" id="stopStickyBtn" style="padding:4px 9px;font-size:12px">停止</button>
  </div>

  <div class="chunk-bar" id="chunkBar">
    <span id="chunkText">正在分段发送…</span>
  </div>

  <div class="stream-bar" id="streamBar">
    <span>⚡ 流式输出中：</span>
    <span class="stream-text" id="streamText"></span>
    <button class="icon-btn" id="stopStreamBtn" style="padding:4px 9px;font-size:12px">结束</button>
  </div>

  <div class="presets-wrap" id="presetsBar"></div>

  <div class="card">
    <textarea id="inputBox" placeholder="输入要显示在 VRChat Chatbox 的文字…"></textarea>
    <div class="meta">
      <span id="counter">0 / ${MAX}</span>
      <span id="statusHint">Ctrl+Enter 发送</span>
    </div>
    <div class="toggles">
      <label><input type="checkbox" id="optSfx" checked> 提示音</label>
      <label><input type="checkbox" id="optStream"> 流式输出</label>
      <label><input type="checkbox" id="optTyping" checked> 自动打字中(…)</label>
      <label><input type="checkbox" id="optSplit" checked> 长文分段</label>
      <label><input type="checkbox" id="optSticky"> 常驻挂牌</label>
    </div>
    <div class="actions">
      <button class="btn btn-danger" id="clearBtn" title="静默清空头顶 Chatbox">清空</button>
      <button class="btn btn-primary" id="sendBtn">发送</button>
    </div>
  </div>

  <div class="card" style="flex:1;display:flex;flex-direction:column;min-height:120px">
    <div class="hist-head">
      <span class="hist-title">最近发送（点击回填，右侧重发）</span>
      <button class="icon-btn" id="clearHistBtn" style="padding:3px 8px;font-size:12px">清记录</button>
    </div>
    <div class="hist-list" id="histList">
      <div class="empty-tip">暂无发送记录</div>
    </div>
  </div>

  <!-- QR Pairing Modal -->
  <div class="modal-bg" id="qrModal">
    <div class="modal">
      <div class="row">
        <strong>手机扫码连接</strong>
        <div class="spacer"></div>
        <button class="icon-btn" id="closeQrBtn">关闭</button>
      </div>
      <div class="row">
        <select id="qrIpSelect"></select>
        <select id="qrModeSelect" style="flex:0 0 110px">
          <option value="web">浏览器扫码</option>
          <option value="app">Android App</option>
        </select>
      </div>
      <div class="qr-box"><img id="qrImg" alt="QR Code"></div>
      <div style="font-size:12px;color:var(--dim);text-align:center" id="qrHint">
        请确保手机与电脑在同一局域网 Wi-Fi 下
      </div>
    </div>
  </div>

  <div class="toast" id="toast"></div>

<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var MAX = ${MAX}, MAXLINES = ${MAXLINES};
  var LOCAL_TOKEN = ${initialTokenJson};

  var inputBox = $('inputBox'), counter = $('counter'), sendBtn = $('sendBtn');
  var clearBtn = $('clearBtn'), histList = $('histList'), presetsBar = $('presetsBar');
  var connBadge = $('connBadge'), connText = $('connText'), authCard = $('authCard');
  var tokenInput = $('tokenInput'), stickyBar = $('stickyBar'), stickyText = $('stickyText');
  var chunkBar = $('chunkBar'), chunkText = $('chunkText');
  var streamBar = $('streamBar'), streamText = $('streamText'), statusHint = $('statusHint');

  // Restore URL pairing token if present
  var params = new URLSearchParams(location.search);
  var urlToken = params.get('token');
  if (urlToken) {
    localStorage.setItem('aost.token', urlToken);
    history.replaceState({}, '', '/');
  } else if (LOCAL_TOKEN && !localStorage.getItem('aost.token')) {
    localStorage.setItem('aost.token', LOCAL_TOKEN);
  }
  tokenInput.value = localStorage.getItem('aost.token') || '';

  // Restore toggles & draft
  $('optSfx').checked = localStorage.getItem('aost.sfx') !== '0';
  $('optStream').checked = localStorage.getItem('aost.stream') === '1';
  $('optTyping').checked = localStorage.getItem('aost.typing') !== '0';
  $('optSplit').checked = localStorage.getItem('aost.split') !== '0';
  inputBox.value = localStorage.getItem('aost.draft') || '';

  ['optSfx', 'optTyping', 'optSplit'].forEach(function (id) {
    $(id).onchange = function () {
      var key = id === 'optSfx' ? 'aost.sfx' : id === 'optTyping' ? 'aost.typing' : 'aost.split';
      localStorage.setItem(key, $(id).checked ? '1' : '0');
      updateCounter();
    };
  });
  $('optSticky').onchange = updateCounter;

  var streamSeq = 0, isComposing = false, streamDebounceTimer = null, hasLocalStream = false;
  function nextStreamId() { return 'w_' + Date.now().toString(36) + '_' + (++streamSeq); }
  var currentStreamId = nextStreamId();

  function refreshStreamUi() {
    var on = $('optStream').checked;
    inputBox.classList.toggle('streaming', on);
    inputBox.placeholder = on
      ? '流式输出已开启：边打字或语音输入边实时同步到头顶，点“定稿发送”完成…'
      : '输入要显示在 VRChat Chatbox 的文字…';
    sendBtn.textContent = on ? '定稿发送' : '发送';
    statusHint.textContent = on ? '边打边显 · Ctrl+Enter 定稿' : 'Ctrl+Enter 发送';
  }

  $('optStream').onchange = function () {
    var on = $('optStream').checked;
    localStorage.setItem('aost.stream', on ? '1' : '0');
    refreshStreamUi();
    updateCounter();
    if (on) {
      clearTimeout(typingOffTimer);
      lastTypingPulse = 0;
      sendTyping(false);
      currentStreamId = nextStreamId();
      if (inputBox.value.trim()) scheduleStreamUpdate(0);
    } else {
      clearTimeout(streamDebounceTimer);
      if (hasLocalStream) {
        var sid = currentStreamId;
        currentStreamId = nextStreamId();
        hasLocalStream = false;
        sendStreamCancel(sid, false, true);
      }
    }
  };

  var toastTimer = null;
  function toast(msg) {
    var el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  function getToken() { return localStorage.getItem('aost.token') || ''; }
  function authHeaders() {
    var t = getToken();
    return t ? { 'Authorization': 'Bearer ' + t } : {};
  }

  function setConn(cls, text) {
    connBadge.className = 'badge ' + cls;
    connText.textContent = text;
  }

  function cpLen(s) { return Array.from(s).length; }
  function updateCounter() {
    var val = inputBox.value;
    var n = cpLen(val);
    var lines = val ? val.split('\\n').length : 1;
    var streamOn = $('optStream').checked;
    var splitOn = $('optSplit').checked && !$('optSticky').checked;
    var over = (n > MAX || lines > MAXLINES);
    var blocked = over && !splitOn && !streamOn;
    var label = n + ' / ' + MAX + (lines > 1 ? ' · ' + lines + '/' + MAXLINES + '行' : '');
    if (over && streamOn && splitOn) label += '（流式滚动 · 发送将分段）';
    else if (over && streamOn) label += '（流式滚动末尾）';
    else if (over && splitOn) label += '（将自动分段）';
    counter.textContent = label;
    counter.className = blocked ? 'over' : (over && streamOn ? 'stream-hint' : (over && splitOn ? 'split-hint' : ''));
    sendBtn.disabled = !val.trim() || blocked;
  }

  var state = { presets: [], history: [] };
  function applyState(st) {
    if (!st) return;
    if (st.sticky && st.sticky.active) {
      stickyText.textContent = st.sticky.text;
      stickyBar.classList.add('show');
    } else {
      stickyBar.classList.remove('show');
    }
    if (st.chunkProgress) {
      chunkText.textContent = '分段发送中：第 ' + st.chunkProgress.current + ' / ' + st.chunkProgress.total + ' 段…';
      chunkBar.classList.add('show');
    } else {
      chunkBar.classList.remove('show');
    }
    if (st.stream && st.stream.active) {
      streamText.textContent = st.stream.displayText || st.stream.text || '';
      streamBar.classList.add('show');
    } else {
      streamBar.classList.remove('show');
      hasLocalStream = false;
    }
  }

  function renderPresets(list) {
    state.presets = list || [];
    presetsBar.innerHTML = '';
    state.presets.forEach(function (text, idx) {
      var btn = document.createElement('button');
      btn.className = 'chip';
      btn.textContent = text;
      btn.title = '点击发送；右键删除';
      btn.onclick = function () { doSend(text, false); };
      btn.oncontextmenu = function (e) {
        e.preventDefault();
        if (confirm('删除快捷短语「' + text + '」？')) {
          var next = state.presets.filter(function (_, i) { return i !== idx; });
          savePresets(next);
        }
      };
      presetsBar.appendChild(btn);
    });
    var add = document.createElement('button');
    add.className = 'chip add';
    add.textContent = '+ 快捷语';
    add.onclick = function () {
      var val = prompt('新增快捷短语（点击即可直接发送）：');
      if (val && val.trim()) {
        savePresets(state.presets.concat([val.trim()]));
      }
    };
    presetsBar.appendChild(add);
  }

  function savePresets(next) {
    fetch('/api/presets', {
      method: 'PUT',
      headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
      body: JSON.stringify({ presets: next }),
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (!j.ok) throw new Error(j.error || '保存失败');
      renderPresets(j.presets);
    }).catch(function (e) { toast('保存失败：' + e.message); });
  }

  function fmtTime(ts) {
    var d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  }

  function renderHistory(items) {
    state.history = items || [];
    histList.innerHTML = '';
    if (!state.history.length) {
      histList.innerHTML = '<div class="empty-tip">暂无发送记录</div>';
      return;
    }
    state.history.slice().reverse().forEach(function (it) {
      var row = document.createElement('div');
      row.className = 'hist-item';
      var body = document.createElement('div');
      body.className = 'hist-body';
      body.textContent = it.fullText || it.text;
      var meta = document.createElement('div');
      meta.className = 'hist-time';
      meta.textContent = fmtTime(it.at)
        + (it.chunks > 1 ? ' · ' + it.chunks + '段' : '')
        + (it.sticky ? ' · 常驻' : '')
        + (it.streamed ? ' · 流式' : '');
      body.appendChild(meta);
      body.onclick = function () {
        inputBox.value = it.fullText || it.text;
        localStorage.setItem('aost.draft', inputBox.value);
        updateCounter();
        inputBox.focus();
      };
      var resend = document.createElement('button');
      resend.className = 'hist-resend';
      resend.textContent = '重发';
      resend.onclick = function () { doSend(it.fullText || it.text, false); };
      row.appendChild(body);
      row.appendChild(resend);
      histList.appendChild(row);
    });
  }

  // ---- WebSocket with auto-reconnect ----
  var ws = null, reconnectTimer = null, wsConnected = false;

  function connect() {
    clearTimeout(reconnectTimer);
    if (ws) { try { ws.close(); } catch (e) {} ws = null; }
    wsConnected = false;
    setConn('warn', '验证中…');

    fetch('/api/auth/verify', { headers: authHeaders(), cache: 'no-store' })
      .then(function (r) {
        if (r.status === 401) {
          setConn('err', '令牌无效');
          authCard.classList.remove('hidden');
          throw new Error('401');
        }
        return r.json();
      })
      .then(function (j) {
        if (!j.ok) throw new Error(j.error || 'verify failed');
        authCard.classList.add('hidden');
        applyState(j.state);
        renderPresets(j.presets);
        renderHistory(j.history);
        openWs();
      })
      .catch(function (e) {
        if (e.message !== '401') {
          setConn('err', '未连接');
          reconnectTimer = setTimeout(connect, 4000);
        }
      });
  }

  function openWs() {
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    var url = proto + location.host + '/ws?token=' + encodeURIComponent(getToken());
    ws = new WebSocket(url);
    ws.onopen = function () {
      wsConnected = true;
      setConn('ok', '已实时连接');
    };
    ws.onmessage = function (ev) {
      try {
        var msg = JSON.parse(ev.data);
        if (msg.type === 'init' && msg.data) {
          applyState(msg.data.state);
          renderPresets(msg.data.presets);
          renderHistory(msg.data.history);
        } else if (msg.type === 'state') {
          applyState(msg.state);
        } else if (msg.type === 'history') {
          renderHistory(msg.items);
        } else if (msg.type === 'presets') {
          renderPresets(msg.presets);
        }
      } catch (e) {}
    };
    ws.onclose = function () {
      wsConnected = false;
      setConn('warn', '重连中…');
      reconnectTimer = setTimeout(connect, 2500);
    };
    ws.onerror = function () { try { ws.close(); } catch (e) {} };
  }

  // ---- Auto-typing keep-alive ----
  var lastTypingPulse = 0, typingOffTimer = null;
  function notifyTyping(active) {
    if (!$('optTyping').checked) return;
    if (active) {
      var now = Date.now();
      clearTimeout(typingOffTimer);
      typingOffTimer = setTimeout(function () { sendTyping(false); }, 3500);
      if (now - lastTypingPulse > 2000) {
        lastTypingPulse = now;
        sendTyping(true);
      }
    } else {
      clearTimeout(typingOffTimer);
      lastTypingPulse = 0;
      sendTyping(false);
    }
  }
  function sendTyping(on) {
    if (wsConnected && ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'typing', on: !!on }));
    } else {
      fetch('/api/typing', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
        body: JSON.stringify({ on: !!on }),
      }).catch(function () {});
    }
  }

  // ---- Live stream helpers ----
  function sendStreamUpdate(text, sid) {
    var payload = { type: 'stream_update', text: text, streamId: sid || currentStreamId };
    if (wsConnected && ws && ws.readyState === 1) {
      ws.send(JSON.stringify(payload));
    } else {
      fetch('/api/stream', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
        body: JSON.stringify({ text: text, streamId: payload.streamId }),
      }).catch(function () {});
    }
  }

  function sendStreamCancel(sid, clear, finalizeSilent) {
    var body = { streamId: sid, clear: !!clear, finalizeSilent: !!finalizeSilent };
    if (wsConnected && ws && ws.readyState === 1) {
      ws.send(JSON.stringify(Object.assign({ type: 'stream_cancel' }, body)));
    } else {
      fetch('/api/stream/cancel', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
        body: JSON.stringify(body),
      }).catch(function () {});
    }
  }

  function scheduleStreamUpdate(delayMs) {
    clearTimeout(streamDebounceTimer);
    if (!$('optStream').checked) return;
    var val = inputBox.value;
    if (!val.trim()) {
      if (hasLocalStream) {
        hasLocalStream = false;
        sendStreamUpdate('', currentStreamId);
      }
      return;
    }
    var run = function () {
      if (!$('optStream').checked) return;
      var latest = inputBox.value;
      if (!latest.trim()) {
        if (hasLocalStream) {
          hasLocalStream = false;
          sendStreamUpdate('', currentStreamId);
        }
        return;
      }
      hasLocalStream = true;
      sendStreamUpdate(latest, currentStreamId);
    };
    if (!delayMs) run();
    else streamDebounceTimer = setTimeout(run, delayMs);
  }

  // ---- Send / Clear / Sticky ----
  function doSend(text, clearInput) {
    if (!text || !text.trim()) return;
    sendBtn.disabled = true;
    clearTimeout(typingOffTimer);
    lastTypingPulse = 0;

    var useStreamEnd = clearInput && $('optStream').checked;
    var endpoint = useStreamEnd ? '/api/stream/end' : '/api/say';
    var payload = {
      text: text,
      sfx: $('optSfx').checked,
      split: $('optSplit').checked && !$('optSticky').checked,
      sticky: $('optSticky').checked,
    };
    if (useStreamEnd) {
      clearTimeout(streamDebounceTimer);
      payload.streamId = currentStreamId;
      currentStreamId = nextStreamId();
      hasLocalStream = false;
    }

    fetch(endpoint, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
      body: JSON.stringify(payload),
    })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (o) {
        if (!o.ok) throw new Error(o.j.error || '发送失败');
        if (clearInput) {
          inputBox.value = '';
          localStorage.setItem('aost.draft', '');
        }
        if (useStreamEnd) {
          toast(o.j.sticky ? '已定稿并开启常驻' : o.j.chunks > 1 ? '已定稿分段发送（共 ' + o.j.chunks + ' 段）' : '已定稿发送');
        } else {
          toast(o.j.sticky ? '已开启常驻挂牌' : o.j.chunks > 1 ? '开始分段发送（共 ' + o.j.chunks + ' 段）' : '已发送');
        }
      })
      .catch(function (e) { toast('发送失败：' + e.message); })
      .finally(function () { updateCounter(); });
  }

  sendBtn.onclick = function () { doSend(inputBox.value, true); };
  clearBtn.onclick = function () {
    clearTimeout(streamDebounceTimer);
    currentStreamId = nextStreamId();
    hasLocalStream = false;
    fetch('/api/clear', { method: 'POST', headers: authHeaders() })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (j.ok) toast('已清空 Chatbox'); })
      .catch(function (e) { toast('清空失败：' + e.message); });
  };
  $('stopStickyBtn').onclick = function () {
    fetch('/api/sticky/stop', { method: 'POST', headers: authHeaders() })
      .then(function () { toast('已停止常驻'); });
  };
  $('stopStreamBtn').onclick = function () {
    clearTimeout(streamDebounceTimer);
    var sid = hasLocalStream ? currentStreamId : null;
    if (hasLocalStream) currentStreamId = nextStreamId();
    hasLocalStream = false;
    var body = { finalizeSilent: true };
    if (sid) body.streamId = sid;
    fetch('/api/stream/cancel', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
      body: JSON.stringify(body),
    }).then(function () { toast('已结束流式输出'); });
  };
  $('clearHistBtn').onclick = function () {
    fetch('/api/history', { method: 'DELETE', headers: authHeaders() });
  };
  $('authToggleBtn').onclick = function () { authCard.classList.toggle('hidden'); };
  $('saveTokenBtn').onclick = function () {
    localStorage.setItem('aost.token', tokenInput.value.trim());
    connect();
  };

  inputBox.addEventListener('compositionstart', function () { isComposing = true; });
  inputBox.addEventListener('compositionend', function () {
    isComposing = false;
    if ($('optStream').checked) scheduleStreamUpdate(40);
  });
  inputBox.addEventListener('input', function (e) {
    localStorage.setItem('aost.draft', inputBox.value);
    updateCounter();
    if ($('optStream').checked) {
      if (!inputBox.value.trim()) {
        scheduleStreamUpdate(0);
        return;
      }
      var data = (e && typeof e.data === 'string') ? e.data : '';
      if (isComposing && data && /^[a-zA-Z' ]+$/.test(data)) return;
      scheduleStreamUpdate(180);
    } else {
      notifyTyping(inputBox.value.trim().length > 0);
    }
  });
  inputBox.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if (!sendBtn.disabled) doSend(inputBox.value, true);
    }
  });

  // ---- QR Modal ----
  function refreshQr() {
    var ip = $('qrIpSelect').value;
    var mode = $('qrModeSelect').value;
    $('qrImg').src = '/api/qr.svg?ip=' + encodeURIComponent(ip) + '&mode=' + encodeURIComponent(mode) + '&token=' + encodeURIComponent(getToken()) + '&_=' + Date.now();
  }
  $('qrBtn').onclick = function () {
    fetch('/api/info', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (info) {
      var sel = $('qrIpSelect');
      sel.innerHTML = '';
      var list = (info.addresses || []);
      if (!list.length) list = [{ address: location.hostname, iface: '当前主机', virtual: false }];
      list.forEach(function (a) {
        var opt = document.createElement('option');
        opt.value = a.address;
        opt.textContent = a.address + ' [' + a.iface + (a.virtual ? ' · 虚拟' : '') + ']';
        sel.appendChild(opt);
      });
      refreshQr();
      $('qrModal').classList.add('show');
    }).catch(function () { toast('获取局域网地址失败'); });
  };
  $('qrIpSelect').onchange = refreshQr;
  $('qrModeSelect').onchange = refreshQr;
  $('closeQrBtn').onclick = function () { $('qrModal').classList.remove('show'); };
  $('qrModal').onclick = function (e) { if (e.target === $('qrModal')) $('qrModal').classList.remove('show'); };

  refreshStreamUi();
  updateCounter();
  connect();
})();
</script>
</body>
</html>`;
}

module.exports = { render };
