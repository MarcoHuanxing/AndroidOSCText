package com.aost.bridge

import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.KeyEvent
import android.view.View
import android.widget.EditText
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import com.aost.bridge.databinding.ActivityMainBinding
import com.google.android.material.chip.Chip
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * AndroidOSCText v2 single-screen messenger.
 *
 * Features:
 *   - Real token verification + persistent WebSocket sync
 *   - Deep-link (aost://pair) & clipboard URL pairing
 *   - Multi-NIC verified LAN auto-discovery
 *   - Debounced auto-typing indicator
 *   - Auto-split long text, silent clear, sticky keep-alive banner
 *   - Synced quick-phrase chips & clickable resendable history list
 */
class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var prefs: Prefs
    private lateinit var historyAdapter: HistoryAdapter
    private var client: BridgeClient? = null

    private var maxChars = 144
    private var maxLines = 9
    private var currentPresets: List<String> = emptyList()

    private var verifyJob: Job? = null
    private var wsJob: Job? = null
    private var discoverJob: Job? = null
    private var typingOffJob: Job? = null
    private var streamDebounceJob: Job? = null
    private var lastTypingPulseMs = 0L

    private var streamSeq = 0
    private var currentStreamId = ""
    private var hasLocalStream = false
    private var suppressComposeWatcher = false

    private fun nextStreamId(): String = "a_${System.currentTimeMillis().toString(36)}_${++streamSeq}"

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        prefs = Prefs(this)
        currentStreamId = nextStreamId()

        historyAdapter = HistoryAdapter(
            onFill = { item ->
                val fill = item.fullText.ifBlank { item.text }
                suppressComposeWatcher = true
                try {
                    binding.composeBox.setText(fill)
                    binding.composeBox.setSelection(binding.composeBox.text?.length ?: 0)
                } finally {
                    suppressComposeWatcher = false
                }
                prefs.draft = fill
                refreshCounter()
                binding.composeBox.requestFocus()
            },
            onResend = { item ->
                sendText(item.fullText.ifBlank { item.text }, clearAfter = false)
            },
        )
        binding.historyRecycler.layoutManager = LinearLayoutManager(this)
        binding.historyRecycler.adapter = historyAdapter

        // Handle deep-link pairing before restoring views
        val pairedFromIntent = applyPairingIntent(intent)

        binding.hostField.setText(prefs.host)
        binding.portField.setText(prefs.port.toString())
        binding.tokenField.setText(prefs.token)
        binding.sfxSwitch.isChecked = prefs.sendSfx
        binding.streamSwitch.isChecked = prefs.liveStream
        binding.autoTypingSwitch.isChecked = prefs.autoTyping
        binding.autoSplitSwitch.isChecked = prefs.autoSplit
        binding.composeBox.setText(prefs.draft)

        // Bug fix vs v1: refresh counter immediately after restoring draft!
        refreshStreamUi()
        refreshCounter()
        renderPresets(emptyList())

        binding.composeBox.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) = Unit
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) = Unit
            override fun afterTextChanged(s: Editable?) {
                if (suppressComposeWatcher) return
                val content = s?.toString().orEmpty()
                prefs.draft = content
                refreshCounter()
                if (binding.streamSwitch.isChecked) {
                    handleLiveStreamInput(content, immediate = false)
                } else {
                    handleAutoTyping(content.isNotBlank())
                }
            }
        })

        // Hardware keyboard Ctrl+Enter sends
        binding.composeBox.setOnKeyListener { _, keyCode, event ->
            if (keyCode == KeyEvent.KEYCODE_ENTER && event.action == KeyEvent.ACTION_DOWN && event.isCtrlPressed) {
                if (binding.sendButton.isEnabled) {
                    sendText(binding.composeBox.text?.toString().orEmpty(), clearAfter = true)
                }
                true
            } else {
                false
            }
        }

        binding.sfxSwitch.setOnCheckedChangeListener { _, checked -> prefs.sendSfx = checked }
        binding.streamSwitch.setOnCheckedChangeListener { _, checked ->
            prefs.liveStream = checked
            refreshStreamUi()
            refreshCounter()
            if (checked) {
                cancelTyping(notifyServer = true)
                currentStreamId = nextStreamId()
                val cur = binding.composeBox.text?.toString().orEmpty()
                if (cur.isNotBlank()) handleLiveStreamInput(cur, immediate = true)
            } else {
                streamDebounceJob?.cancel()
                if (hasLocalStream) {
                    val sid = currentStreamId
                    currentStreamId = nextStreamId()
                    hasLocalStream = false
                    val c = client
                    if (c != null) {
                        lifecycleScope.launch { c.streamCancel(streamId = sid, finalizeSilent = true) }
                    }
                }
            }
        }
        binding.autoTypingSwitch.setOnCheckedChangeListener { _, checked ->
            prefs.autoTyping = checked
            if (!checked) cancelTyping(notifyServer = true)
        }
        binding.autoSplitSwitch.setOnCheckedChangeListener { _, checked ->
            prefs.autoSplit = checked
            refreshCounter()
        }
        binding.stickySwitch.setOnCheckedChangeListener { _, _ -> refreshCounter() }

        binding.sendButton.setOnClickListener {
            sendText(binding.composeBox.text?.toString().orEmpty(), clearAfter = true)
        }
        binding.clearButton.setOnClickListener { clearChatbox() }
        binding.stopStickyButton.setOnClickListener { stopSticky() }
        binding.stopStreamButton.setOnClickListener { stopStream() }
        binding.clearHistoryButton.setOnClickListener { clearHistory() }

        binding.settingsToggle.setOnClickListener {
            val showing = binding.settingsPanel.visibility == View.VISIBLE
            binding.settingsPanel.visibility = if (showing) View.GONE else View.VISIBLE
        }
        binding.connectButton.setOnClickListener {
            saveSettings()
            connectAndSync(announce = true)
        }
        binding.discoverButton.setOnClickListener { runDiscovery() }
        binding.pastePairButton.setOnClickListener { pastePairingLink() }

        buildClient()
        if (pairedFromIntent) {
            toast(getString(R.string.toast_paired))
        }
        connectAndSync(announce = false)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (applyPairingIntent(intent)) {
            binding.hostField.setText(prefs.host)
            binding.portField.setText(prefs.port.toString())
            binding.tokenField.setText(prefs.token)
            buildClient()
            toast(getString(R.string.toast_paired))
            connectAndSync(announce = true)
        }
    }

    override fun onDestroy() {
        wsJob?.cancel()
        verifyJob?.cancel()
        discoverJob?.cancel()
        typingOffJob?.cancel()
        streamDebounceJob?.cancel()
        super.onDestroy()
    }

    private fun applyPairingIntent(intent: Intent?): Boolean {
        val data = intent?.dataString ?: return false
        val info = BridgeClient.parsePairingUri(data) ?: return false
        prefs.host = info.host
        prefs.port = info.port
        if (info.token.isNotBlank()) prefs.token = info.token
        return true
    }

    private fun pastePairingLink() {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val raw = cm.primaryClip?.getItemAt(0)?.coerceToText(this)?.toString().orEmpty()
        val info = BridgeClient.parsePairingUri(raw)
        if (info == null) {
            toast(getString(R.string.toast_pair_invalid))
            return
        }
        binding.hostField.setText(info.host)
        binding.portField.setText(info.port.toString())
        if (info.token.isNotBlank()) binding.tokenField.setText(info.token)
        saveSettings()
        toast(getString(R.string.toast_paired))
        connectAndSync(announce = true)
    }

    private fun buildClient() {
        client = BridgeClient(prefs.host, prefs.port, prefs.token)
    }

    private fun saveSettings() {
        val host = binding.hostField.text.toString().trim()
        val port = binding.portField.text.toString().trim().toIntOrNull() ?: BuildConfig.DEFAULT_PORT
        prefs.host = if (host.isBlank()) BuildConfig.DEFAULT_HOST else host
        prefs.port = port
        prefs.token = binding.tokenField.text.toString().trim()
        prefs.sendSfx = binding.sfxSwitch.isChecked
        prefs.liveStream = binding.streamSwitch.isChecked
        prefs.autoTyping = binding.autoTypingSwitch.isChecked
        prefs.autoSplit = binding.autoSplitSwitch.isChecked
        buildClient()
    }

    private fun refreshStreamUi() {
        val on = binding.streamSwitch.isChecked
        binding.composeBox.hint = getString(if (on) R.string.hint_compose_stream else R.string.hint_compose)
        binding.composeBox.setBackgroundColor(if (on) 0xFF122026.toInt() else 0xFF151923.toInt())
        binding.sendButton.text = getString(if (on) R.string.send_commit else R.string.send)
    }

    private fun codePointLength(text: String): Int = text.codePointCount(0, text.length)

    private fun lineCount(text: String): Int =
        if (text.isEmpty()) 1 else text.count { it == '\n' } + 1

    private fun refreshCounter() {
        val text = binding.composeBox.text?.toString().orEmpty()
        val chars = codePointLength(text)
        val lines = lineCount(text)
        val streamOn = binding.streamSwitch.isChecked
        val splitOn = binding.autoSplitSwitch.isChecked && !binding.stickySwitch.isChecked
        val over = chars > maxChars || lines > maxLines
        val blocked = over && !splitOn && !streamOn

        val base = if (lines > 1) {
            getString(R.string.counter_lines_format, chars, maxChars, lines, maxLines)
        } else {
            getString(R.string.counter_format, chars, maxChars)
        }
        binding.countLabel.text = when {
            over && streamOn && splitOn -> base + getString(R.string.counter_stream_split)
            over && streamOn -> base + getString(R.string.counter_stream_rolling)
            over && splitOn -> base + getString(R.string.counter_will_split)
            else -> base
        }
        binding.countLabel.setTextColor(
            when {
                blocked -> 0xFFF85149.toInt()
                over && streamOn -> 0xFF2DD4BF.toInt()
                over && splitOn -> 0xFFE3B341.toInt()
                else -> 0xFF8A93A6.toInt()
            }
        )
        binding.sendButton.isEnabled = text.isNotBlank() && !blocked
    }

    private fun setStatus(text: String, color: Int) {
        binding.statusLabel.text = text
        binding.statusLabel.setTextColor(color)
    }

    private fun connectAndSync(announce: Boolean) {
        verifyJob?.cancel()
        wsJob?.cancel()
        val c = client ?: return
        setStatus(getString(R.string.status_checking), 0xFFE3B341.toInt())

        verifyJob = lifecycleScope.launch {
            val res = c.verifyAuth()
            if (res.ok && res.snapshot != null) {
                applySnapshot(res.snapshot)
                binding.settingsPanel.visibility = View.GONE
                setStatus(getString(R.string.status_connected_config, c.host, c.port), 0xFF3FB950.toInt())
                if (announce) toast(getString(R.string.toast_connected))
                startWebSocket(c)
            } else if (res.unauthorized) {
                binding.settingsPanel.visibility = View.VISIBLE
                setStatus(getString(R.string.status_unauthorized), 0xFFF85149.toInt())
                if (announce) toast(getString(R.string.status_unauthorized))
            } else {
                setStatus(getString(R.string.status_failed, res.error ?: "?"), 0xFFF85149.toInt())
                if (announce) toast(getString(R.string.toast_failed, res.error ?: "?"))
            }
        }
    }

    private fun startWebSocket(c: BridgeClient) {
        wsJob?.cancel()
        wsJob = lifecycleScope.launch {
            c.runWebSocketLoop(object : BridgeClient.WsListener {
                override fun onConnected() = runOnUiThread {
                    setStatus(getString(R.string.status_live_config, c.host, c.port), 0xFF3FB950.toInt())
                }

                override fun onSnapshot(snapshot: BridgeClient.Snapshot) = runOnUiThread {
                    applySnapshot(snapshot)
                }

                override fun onState(state: BridgeClient.ChatboxState) = runOnUiThread {
                    applyChatboxState(state)
                }

                override fun onHistory(items: List<BridgeClient.HistoryItem>) = runOnUiThread {
                    applyHistory(items)
                }

                override fun onPresets(presets: List<String>) = runOnUiThread {
                    renderPresets(presets)
                }

                override fun onDisconnected(reason: String) = runOnUiThread {
                    if (reason == "401") {
                        binding.settingsPanel.visibility = View.VISIBLE
                        setStatus(getString(R.string.status_unauthorized), 0xFFF85149.toInt())
                    } else {
                        setStatus(getString(R.string.status_reconnecting), 0xFFE3B341.toInt())
                    }
                }
            })
        }
    }

    private fun applySnapshot(s: BridgeClient.Snapshot) {
        maxChars = s.maxChars
        maxLines = s.maxLines
        refreshCounter()
        applyChatboxState(s.state)
        renderPresets(s.presets)
        applyHistory(s.history)
    }

    private fun applyChatboxState(st: BridgeClient.ChatboxState) {
        if (st.stickyActive) {
            binding.stickyBanner.visibility = View.VISIBLE
            binding.stickyText.text = getString(R.string.sticky_active_prefix, st.stickyText)
        } else {
            binding.stickyBanner.visibility = View.GONE
        }

        if (st.chunkTotal > 1 && st.chunkCurrent > 0) {
            binding.chunkBanner.visibility = View.VISIBLE
            binding.chunkBanner.text = getString(R.string.chunk_progress, st.chunkCurrent, st.chunkTotal)
        } else {
            binding.chunkBanner.visibility = View.GONE
        }

        if (st.streamActive) {
            binding.streamBanner.visibility = View.VISIBLE
            binding.streamText.text = getString(R.string.stream_active_prefix, st.streamText)
        } else {
            binding.streamBanner.visibility = View.GONE
            hasLocalStream = false
        }
    }

    private fun applyHistory(items: List<BridgeClient.HistoryItem>) {
        historyAdapter.submitList(items)
        binding.historyEmpty.visibility = if (items.isEmpty()) View.VISIBLE else View.GONE
    }

    private fun renderPresets(presets: List<String>) {
        currentPresets = presets
        binding.presetChipGroup.removeAllViews()

        for ((index, phrase) in presets.withIndex()) {
            val chip = Chip(this).apply {
                text = phrase
                isClickable = true
                setOnClickListener { sendText(phrase, clearAfter = false) }
                setOnLongClickListener {
                    AlertDialog.Builder(this@MainActivity)
                        .setTitle(R.string.preset_delete_title)
                        .setMessage(phrase)
                        .setPositiveButton(R.string.delete) { _, _ ->
                            val next = currentPresets.filterIndexed { i, _ -> i != index }
                            persistPresets(next)
                        }
                        .setNegativeButton(R.string.cancel, null)
                        .show()
                    true
                }
            }
            binding.presetChipGroup.addView(chip)
        }

        val addChip = Chip(this).apply {
            text = getString(R.string.preset_add_chip)
            isClickable = true
            setOnClickListener { promptAddPreset() }
        }
        binding.presetChipGroup.addView(addChip)
    }

    private fun promptAddPreset() {
        val input = EditText(this).apply {
            hint = getString(R.string.preset_add_hint)
            setPadding(48, 32, 48, 32)
        }
        AlertDialog.Builder(this)
            .setTitle(R.string.preset_add_title)
            .setView(input)
            .setPositiveButton(R.string.save) { _, _ ->
                val text = input.text.toString().trim()
                if (text.isNotEmpty()) {
                    persistPresets(currentPresets + text)
                }
            }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private fun persistPresets(next: List<String>) {
        val c = client ?: return
        lifecycleScope.launch {
            val r = c.savePresets(next)
            if (r.ok) {
                renderPresets(next)
            } else {
                toast(getString(R.string.toast_failed, r.error ?: "?"))
            }
        }
    }

    private fun runDiscovery() {
        discoverJob?.cancel()
        binding.discoverButton.isEnabled = false
        setStatus(getString(R.string.discovering), 0xFFE3B341.toInt())

        discoverJob = lifecycleScope.launch {
            val found = try {
                DiscoveryClient().discover()
            } catch (_: Exception) {
                emptyList()
            }
            binding.discoverButton.isEnabled = true

            if (found.isEmpty()) {
                setStatus(getString(R.string.discover_none), 0xFFF85149.toInt())
                return@launch
            }

            val best = found.first()
            binding.hostField.setText(best.host)
            binding.portField.setText(best.port.toString())
            saveSettings()
            setStatus(getString(R.string.discover_found, found.size, "${best.host}:${best.port}"), 0xFF3FB950.toInt())
            connectAndSync(announce = true)
        }
    }

    private fun handleAutoTyping(hasContent: Boolean) {
        if (!binding.autoTypingSwitch.isChecked) return
        val c = client ?: return
        if (!hasContent) {
            cancelTyping(notifyServer = true)
            return
        }
        typingOffJob?.cancel()
        typingOffJob = lifecycleScope.launch {
            delay(3500L)
            lastTypingPulseMs = 0L
            c.setTyping(false)
        }
        val now = System.currentTimeMillis()
        if (now - lastTypingPulseMs >= 2000L) {
            lastTypingPulseMs = now
            lifecycleScope.launch { c.setTyping(true) }
        }
    }

    private fun cancelTyping(notifyServer: Boolean) {
        typingOffJob?.cancel()
        lastTypingPulseMs = 0L
        if (notifyServer) {
            val c = client ?: return
            lifecycleScope.launch { c.setTyping(false) }
        }
    }

    private fun handleLiveStreamInput(content: String, immediate: Boolean) {
        val c = client ?: return
        streamDebounceJob?.cancel()
        if (content.isBlank()) {
            if (hasLocalStream) {
                hasLocalStream = false
                val sid = currentStreamId
                lifecycleScope.launch { c.streamUpdate("", streamId = sid) }
            }
            return
        }
        val sid = currentStreamId
        streamDebounceJob = lifecycleScope.launch {
            if (!immediate) delay(180L)
            hasLocalStream = true
            c.streamUpdate(content, streamId = sid)
        }
    }

    private fun sendText(text: String, clearAfter: Boolean) {
        val c = client ?: return
        if (text.isBlank()) return

        cancelTyping(notifyServer = false)
        binding.sendButton.isEnabled = false
        val sticky = binding.stickySwitch.isChecked
        val split = binding.autoSplitSwitch.isChecked && !sticky
        val sfx = binding.sfxSwitch.isChecked
        val useStreamEnd = clearAfter && binding.streamSwitch.isChecked
        val sid = if (useStreamEnd) {
            streamDebounceJob?.cancel()
            val prev = currentStreamId
            currentStreamId = nextStreamId()
            hasLocalStream = false
            prev
        } else null

        lifecycleScope.launch {
            val r = if (useStreamEnd) {
                c.streamEnd(text, streamId = sid, sfx = sfx, split = split, sticky = sticky)
            } else {
                c.say(text, sfx = sfx, split = split, sticky = sticky)
            }
            if (r.ok) {
                if (clearAfter) {
                    suppressComposeWatcher = true
                    try {
                        binding.composeBox.setText("")
                    } finally {
                        suppressComposeWatcher = false
                    }
                    prefs.draft = ""
                }
                val msg = if (useStreamEnd) {
                    when {
                        r.sticky -> getString(R.string.toast_stream_sticky_started)
                        r.chunks > 1 -> getString(R.string.toast_stream_split_started, r.chunks)
                        else -> getString(R.string.toast_stream_committed)
                    }
                } else {
                    when {
                        r.sticky -> getString(R.string.toast_sticky_started)
                        r.chunks > 1 -> getString(R.string.toast_split_started, r.chunks)
                        else -> getString(R.string.status_sent)
                    }
                }
                toast(msg)
            } else {
                toast(getString(R.string.toast_failed, r.error ?: "?"))
            }
            refreshCounter()
        }
    }

    private fun clearChatbox() {
        val c = client ?: return
        cancelTyping(notifyServer = false)
        streamDebounceJob?.cancel()
        currentStreamId = nextStreamId()
        hasLocalStream = false
        lifecycleScope.launch {
            val r = c.clear()
            toast(if (r.ok) getString(R.string.toast_cleared) else getString(R.string.toast_failed, r.error ?: "?"))
        }
    }

    private fun stopSticky() {
        val c = client ?: return
        lifecycleScope.launch {
            val r = c.stopSticky()
            if (r.ok) toast(getString(R.string.toast_sticky_stopped))
        }
    }

    private fun stopStream() {
        val c = client ?: return
        streamDebounceJob?.cancel()
        val sid = if (hasLocalStream) {
            val prev = currentStreamId
            currentStreamId = nextStreamId()
            hasLocalStream = false
            prev
        } else null
        lifecycleScope.launch {
            val r = c.streamCancel(streamId = sid, finalizeSilent = true)
            if (r.ok) toast(getString(R.string.toast_stream_stopped))
        }
    }

    private fun clearHistory() {
        val c = client ?: return
        lifecycleScope.launch { c.clearHistory() }
    }

    private fun toast(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
    }
}
