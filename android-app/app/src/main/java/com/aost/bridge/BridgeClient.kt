package com.aost.bridge

import android.net.Uri
import android.util.Base64
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.InputStream
import java.io.OutputStream
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import java.net.URLEncoder
import java.security.SecureRandom

/**
 * Zero-dependency HTTP + RFC 6455 WebSocket client for AndroidOSCText PC bridge v2.
 */
class BridgeClient(val host: String, val port: Int, val token: String) {

    data class ApiResult(val ok: Boolean, val code: Int = 0, val body: String = "", val error: String? = null)

    data class PairingInfo(val host: String, val port: Int, val token: String)

    data class HistoryItem(
        val id: String,
        val at: Long,
        val text: String,
        val fullText: String,
        val chunks: Int,
        val sticky: Boolean,
        val streamed: Boolean = false,
    )

    data class ChatboxState(
        val typing: Boolean = false,
        val stickyActive: Boolean = false,
        val stickyText: String = "",
        val chunkCurrent: Int = 0,
        val chunkTotal: Int = 0,
        val streamActive: Boolean = false,
        val streamText: String = "",
        val streamUpdates: Int = 0,
    )

    data class Snapshot(
        val maxChars: Int = 144,
        val maxLines: Int = 9,
        val state: ChatboxState = ChatboxState(),
        val presets: List<String> = emptyList(),
        val history: List<HistoryItem> = emptyList(),
    )

    data class VerifyResult(val ok: Boolean, val unauthorized: Boolean = false, val snapshot: Snapshot? = null, val error: String? = null)

    data class SayResult(val ok: Boolean, val text: String = "", val chunks: Int = 1, val sticky: Boolean = false, val error: String? = null)

    interface WsListener {
        fun onConnected()
        fun onSnapshot(snapshot: Snapshot)
        fun onState(state: ChatboxState)
        fun onHistory(items: List<HistoryItem>)
        fun onPresets(presets: List<String>)
        fun onDisconnected(reason: String)
    }

    @Volatile
    private var activeWsOut: OutputStream? = null

    private fun baseUrl() = "http://$host:$port"

    private suspend fun request(
        method: String,
        path: String,
        jsonBody: String? = null,
        timeoutMs: Int = 5000,
    ): ApiResult = withContext(Dispatchers.IO) {
        var conn: HttpURLConnection? = null
        try {
            val url = URL(baseUrl() + path)
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                if (token.isNotBlank()) {
                    setRequestProperty("Authorization", "Bearer $token")
                }
                if (jsonBody != null) {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                }
            }
            if (jsonBody != null) {
                OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(jsonBody) }
            }

            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader()?.use(BufferedReader::readText).orEmpty()
            if (code in 200..299) {
                ApiResult(true, code, body)
            } else {
                ApiResult(false, code, body, parseError(body) ?: "HTTP $code")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            ApiResult(false, 0, "", e.message ?: e.javaClass.simpleName)
        } finally {
            conn?.disconnect()
        }
    }

    /** Real authenticated handshake — detects wrong/missing token immediately! */
    suspend fun verifyAuth(): VerifyResult {
        val r = request("GET", "/api/auth/verify")
        if (!r.ok) {
            return VerifyResult(ok = false, unauthorized = r.code == 401, error = r.error)
        }
        return try {
            val j = JSONObject(r.body)
            VerifyResult(ok = true, snapshot = parseSnapshot(j))
        } catch (e: Exception) {
            VerifyResult(ok = false, error = "Invalid server response")
        }
    }

    suspend fun say(
        text: String,
        sfx: Boolean = true,
        split: Boolean = true,
        sticky: Boolean = false,
    ): SayResult {
        val payload = JSONObject().apply {
            put("text", text)
            put("sfx", sfx)
            put("split", split)
            put("sticky", sticky)
        }
        val r = request("POST", "/api/say", payload.toString(), timeoutMs = 10000)
        if (!r.ok) return SayResult(false, error = r.error)
        return try {
            val j = JSONObject(r.body)
            SayResult(
                ok = true,
                text = j.optString("text", text),
                chunks = j.optInt("chunks", 1),
                sticky = j.optBoolean("sticky", false),
            )
        } catch (_: Exception) {
            SayResult(true, text = text)
        }
    }

    suspend fun clear(): ApiResult = request("POST", "/api/clear")

    suspend fun stopSticky(): ApiResult = request("POST", "/api/sticky/stop")

    suspend fun sendWsJson(payload: JSONObject): Boolean = withContext(Dispatchers.IO) {
        val out = activeWsOut ?: return@withContext false
        try {
            val bytes = payload.toString().toByteArray(Charsets.UTF_8)
            if (bytes.size >= 65536) return@withContext false
            writeMaskedFrame(out, 0x1, bytes)
            true
        } catch (_: Exception) {
            false
        }
    }

    suspend fun streamUpdate(text: String, streamId: String? = null): ApiResult {
        val wsPayload = JSONObject().apply {
            put("type", "stream_update")
            put("text", text)
            if (!streamId.isNullOrBlank()) put("streamId", streamId)
        }
        if (sendWsJson(wsPayload)) {
            return ApiResult(true, 200)
        }
        val httpPayload = JSONObject().apply {
            put("text", text)
            if (!streamId.isNullOrBlank()) put("streamId", streamId)
        }
        return request("POST", "/api/stream", httpPayload.toString(), timeoutMs = 4000)
    }

    suspend fun streamEnd(
        text: String,
        streamId: String? = null,
        sfx: Boolean = true,
        split: Boolean = true,
        sticky: Boolean = false,
    ): SayResult {
        val payload = JSONObject().apply {
            put("text", text)
            if (!streamId.isNullOrBlank()) put("streamId", streamId)
            put("sfx", sfx)
            put("split", split)
            put("sticky", sticky)
        }
        val r = request("POST", "/api/stream/end", payload.toString(), timeoutMs = 10000)
        if (!r.ok) return SayResult(false, error = r.error)
        return try {
            val j = JSONObject(r.body)
            SayResult(
                ok = true,
                text = j.optString("text", text),
                chunks = j.optInt("chunks", 1),
                sticky = j.optBoolean("sticky", false),
            )
        } catch (_: Exception) {
            SayResult(true, text = text)
        }
    }

    suspend fun streamCancel(
        streamId: String? = null,
        clear: Boolean = false,
        finalizeSilent: Boolean = false,
    ): ApiResult {
        val payload = JSONObject().apply {
            if (!streamId.isNullOrBlank()) put("streamId", streamId)
            put("clear", clear)
            put("finalizeSilent", finalizeSilent)
        }
        return request("POST", "/api/stream/cancel", payload.toString(), timeoutMs = 4000)
    }

    suspend fun setTyping(on: Boolean): ApiResult {
        val payload = JSONObject().apply { put("on", on) }
        return request("POST", "/api/typing", payload.toString(), timeoutMs = 3000)
    }

    suspend fun savePresets(presets: List<String>): ApiResult {
        val arr = JSONArray()
        presets.forEach { arr.put(it) }
        val payload = JSONObject().apply { put("presets", arr) }
        return request("PUT", "/api/presets", payload.toString())
    }

    suspend fun clearHistory(): ApiResult = request("DELETE", "/api/history")

    /**
     * Persistent WebSocket loop with automatic reconnection.
     * Run inside a cancellable coroutine (e.g. lifecycleScope.launch).
     */
    suspend fun runWebSocketLoop(listener: WsListener) = withContext(Dispatchers.IO) {
        var backoffMs = 1500L
        while (currentCoroutineContext().isActive) {
            var socket: Socket? = null
            var wsOutRef: OutputStream? = null
            try {
                socket = Socket()
                socket.connect(InetSocketAddress(host, port), 4000)
                socket.soTimeout = 35000
                val out = socket.getOutputStream()
                val input = BufferedInputStream(socket.getInputStream())

                val keyBytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
                val wsKey = Base64.encodeToString(keyBytes, Base64.NO_WRAP)
                val qToken = if (token.isNotBlank()) "?token=" + URLEncoder.encode(token, "UTF-8") else ""
                val req = buildString {
                    append("GET /ws").append(qToken).append(" HTTP/1.1\r\n")
                    append("Host: ").append(host).append(":").append(port).append("\r\n")
                    append("Upgrade: websocket\r\n")
                    append("Connection: Upgrade\r\n")
                    append("Sec-WebSocket-Key: ").append(wsKey).append("\r\n")
                    append("Sec-WebSocket-Version: 13\r\n\r\n")
                }
                out.write(req.toByteArray(Charsets.UTF_8))
                out.flush()

                val statusLine = readHeaderBlock(input)
                if (!statusLine.contains("101")) {
                    val reason = if (statusLine.contains("401")) "401" else statusLine.ifBlank { "handshake failed" }
                    listener.onDisconnected(reason)
                    if (reason == "401") break
                    delay(backoffMs)
                    backoffMs = (backoffMs * 2).coerceAtMost(8000L)
                    continue
                }

                backoffMs = 1500L
                wsOutRef = out
                activeWsOut = out
                listener.onConnected()

                // Frame reading loop
                while (currentCoroutineContext().isActive) {
                    val frame = readWsFrame(input) ?: break
                    when (frame.opcode) {
                        0x1 -> handleWsText(String(frame.payload, Charsets.UTF_8), listener)
                        0x9 -> writeMaskedFrame(out, 0xA, frame.payload) // Pong
                        0x8 -> break // Close
                    }
                }
                listener.onDisconnected("closed")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                listener.onDisconnected(e.message ?: "disconnected")
            } finally {
                if (activeWsOut === wsOutRef) activeWsOut = null
                try { socket?.close() } catch (_: Exception) {}
            }
            delay(backoffMs)
            backoffMs = (backoffMs * 2).coerceAtMost(8000L)
        }
    }

    private fun handleWsText(raw: String, listener: WsListener) {
        try {
            val msg = JSONObject(raw)
            when (msg.optString("type")) {
                "init" -> msg.optJSONObject("data")?.let { listener.onSnapshot(parseSnapshot(it)) }
                "state" -> msg.optJSONObject("state")?.let { listener.onState(parseState(it)) }
                "history" -> msg.optJSONArray("items")?.let { listener.onHistory(parseHistory(it)) }
                "presets" -> msg.optJSONArray("presets")?.let { listener.onPresets(parsePresets(it)) }
            }
        } catch (_: Exception) {}
    }

    private data class WsFrame(val opcode: Int, val payload: ByteArray)

    private fun readHeaderBlock(input: InputStream): String {
        val sb = StringBuilder()
        var state = 0
        while (sb.length < 4096) {
            val b = input.read()
            if (b == -1) break
            sb.append(b.toChar())
            state = when {
                state == 0 && b == '\r'.code -> 1
                state == 1 && b == '\n'.code -> 2
                state == 2 && b == '\r'.code -> 3
                state == 3 && b == '\n'.code -> return sb.toString().lineSequence().firstOrNull().orEmpty()
                else -> 0
            }
        }
        return sb.toString().lineSequence().firstOrNull().orEmpty()
    }

    private fun readExact(input: InputStream, count: Int): ByteArray? {
        val buf = ByteArray(count)
        var off = 0
        while (off < count) {
            val n = input.read(buf, off, count - off)
            if (n == -1) return null
            off += n
        }
        return buf
    }

    private fun readWsFrame(input: InputStream): WsFrame? {
        val hdr = readExact(input, 2) ?: return null
        val opcode = hdr[0].toInt() and 0x0F
        val masked = (hdr[1].toInt() and 0x80) != 0
        var len = (hdr[1].toInt() and 0x7F).toLong()
        if (len == 126L) {
            val ext = readExact(input, 2) ?: return null
            len = (((ext[0].toInt() and 0xFF) shl 8) or (ext[1].toInt() and 0xFF)).toLong()
        } else if (len == 127L) {
            val ext = readExact(input, 8) ?: return null
            len = 0L
            for (i in 0 until 8) len = (len shl 8) or (ext[i].toLong() and 0xFF)
        }
        if (len < 0 || len > 512 * 1024) return null
        val maskKey = if (masked) (readExact(input, 4) ?: return null) else null
        val payload = readExact(input, len.toInt()) ?: return null
        if (maskKey != null) {
            for (i in payload.indices) {
                payload[i] = (payload[i].toInt() xor maskKey[i and 3].toInt()).toByte()
            }
        }
        return WsFrame(opcode, payload)
    }

    private fun writeMaskedFrame(out: OutputStream, opcode: Int, payload: ByteArray) {
        val mask = ByteArray(4).also { SecureRandom().nextBytes(it) }
        val len = payload.size
        val header = when {
            len < 126 -> byteArrayOf((0x80 or opcode).toByte(), (0x80 or len).toByte())
            len < 65536 -> byteArrayOf(
                (0x80 or opcode).toByte(),
                (0x80 or 126).toByte(),
                ((len ushr 8) and 0xFF).toByte(),
                (len and 0xFF).toByte(),
            )
            else -> return
        }
        val masked = ByteArray(len)
        for (i in payload.indices) masked[i] = (payload[i].toInt() xor mask[i and 3].toInt()).toByte()
        synchronized(out) {
            out.write(header)
            out.write(mask)
            out.write(masked)
            out.flush()
        }
    }

    companion object {
        /**
         * Parse pairing links from QR scan or clipboard:
         *   - aost://pair?host=192.168.1.10&port=7712&token=xxxx
         *   - http://192.168.1.10:7712/?token=xxxx
         */
        fun parsePairingUri(raw: String): PairingInfo? {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) return null
            return try {
                val uri = Uri.parse(trimmed)
                val scheme = uri.scheme?.lowercase() ?: return null
                when (scheme) {
                    "aost" -> {
                        val h = uri.getQueryParameter("host")?.trim().orEmpty()
                        val p = uri.getQueryParameter("port")?.toIntOrNull() ?: BuildConfig.DEFAULT_PORT
                        val t = uri.getQueryParameter("token")?.trim().orEmpty()
                        if (h.isNotEmpty()) PairingInfo(h, p, t) else null
                    }
                    "http", "https" -> {
                        val h = uri.host?.trim().orEmpty()
                        val p = if (uri.port > 0) uri.port else BuildConfig.DEFAULT_PORT
                        val t = uri.getQueryParameter("token")?.trim().orEmpty()
                        if (h.isNotEmpty()) PairingInfo(h, p, t) else null
                    }
                    else -> null
                }
            } catch (_: Exception) {
                null
            }
        }

        private fun parseError(body: String): String? = try {
            JSONObject(body).optString("error").ifBlank { null }
        } catch (_: Exception) {
            null
        }

        fun parseSnapshot(j: JSONObject): Snapshot {
            val limits = j.optJSONObject("limits")
            return Snapshot(
                maxChars = limits?.optInt("maxChars", 144) ?: 144,
                maxLines = limits?.optInt("maxLines", 9) ?: 9,
                state = j.optJSONObject("state")?.let { parseState(it) } ?: ChatboxState(),
                presets = j.optJSONArray("presets")?.let { parsePresets(it) } ?: emptyList(),
                history = j.optJSONArray("history")?.let { parseHistory(it) } ?: emptyList(),
            )
        }

        fun parseState(s: JSONObject): ChatboxState {
            val sticky = s.optJSONObject("sticky")
            val chunk = s.optJSONObject("chunkProgress")
            val stream = s.optJSONObject("stream")
            val streamDisplay = stream?.optString("displayText", "")
                ?.ifBlank { stream.optString("text", "") }
                ?: ""
            return ChatboxState(
                typing = s.optBoolean("typing", false),
                stickyActive = sticky?.optBoolean("active", false) ?: false,
                stickyText = sticky?.optString("text", "") ?: "",
                chunkCurrent = chunk?.optInt("current", 0) ?: 0,
                chunkTotal = chunk?.optInt("total", 0) ?: 0,
                streamActive = stream?.optBoolean("active", false) ?: false,
                streamText = streamDisplay,
                streamUpdates = stream?.optInt("updates", 0) ?: 0,
            )
        }

        fun parsePresets(arr: JSONArray): List<String> = buildList {
            for (i in 0 until arr.length()) {
                val s = arr.optString(i).trim()
                if (s.isNotEmpty()) add(s)
            }
        }

        fun parseHistory(arr: JSONArray): List<HistoryItem> = buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                add(
                    HistoryItem(
                        id = o.optString("id", i.toString()),
                        at = o.optLong("at", 0L),
                        text = o.optString("text", ""),
                        fullText = o.optString("fullText", o.optString("text", "")),
                        chunks = o.optInt("chunks", 1),
                        sticky = o.optBoolean("sticky", false),
                        streamed = o.optBoolean("streamed", false),
                    )
                )
            }
        }
    }
}
