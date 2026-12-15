package com.aost.bridge

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.URL

/**
 * Multi-NIC aware LAN auto-discovery client.
 *
 * Collects candidate IPv4 addresses returned by the PC bridge (UDP 7713) plus
 * the packet source IP, then probes /api/health in parallel to pick an IP that
 * is genuinely reachable from this phone (skipping WSL/VMware/VPN virtual NICs).
 */
class DiscoveryClient {

    data class Endpoint(
        val host: String,
        val port: Int,
        val name: String,
        val version: String,
        val requiresToken: Boolean,
        val verified: Boolean = false,
    )

    companion object {
        const val DISCOVERY_PORT = 7713
        private const val MAGIC = "AOST-DISCOVER"
        private const val TIMEOUT_MS = 2200
    }

    suspend fun discover(): List<Endpoint> = withContext(Dispatchers.IO) {
        val candidates = LinkedHashMap<String, Endpoint>()
        val socket = DatagramSocket().apply {
            broadcast = true
            soTimeout = 350
            reuseAddress = true
        }

        try {
            val probe = JSONObject().apply { put("aost", MAGIC) }
                .toString().toByteArray(Charsets.UTF_8)
            val targets = broadcastTargets()

            // Send two sweeps 300ms apart for reliability over lossy Wi-Fi
            for (attempt in 0..1) {
                for (target in targets) {
                    try {
                        socket.send(DatagramPacket(probe, probe.size, InetAddress.getByName(target), DISCOVERY_PORT))
                    } catch (_: Exception) {}
                }
                val sweepEnd = System.currentTimeMillis() + (if (attempt == 0) 600L else (TIMEOUT_MS - 600L))
                val buf = ByteArray(2048)
                while (System.currentTimeMillis() < sweepEnd) {
                    val packet = DatagramPacket(buf, buf.size)
                    try {
                        socket.receive(packet)
                        parseReply(packet, candidates)
                    } catch (_: SocketTimeoutException) {
                        continue
                    }
                }
                if (candidates.isNotEmpty() && attempt == 0) break
            }
        } finally {
            try { socket.close() } catch (_: Exception) {}
        }

        if (candidates.isEmpty()) return@withContext emptyList()

        // Verify HTTP reachability in parallel so virtual adapter IPs are filtered out
        val verified = coroutineScope {
            candidates.values.map { ep ->
                async(Dispatchers.IO) {
                    val ok = probeHttp(ep.host, ep.port)
                    ep.copy(verified = ok)
                }
            }.awaitAll()
        }

        val reachable = verified.filter { it.verified }
        if (reachable.isNotEmpty()) reachable else verified
    }

    private fun probeHttp(host: String, port: Int): Boolean {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL("http://$host:$port/api/health").openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 1200
                readTimeout = 1200
            }
            conn.responseCode in 200..299
        } catch (_: Exception) {
            false
        } finally {
            conn?.disconnect()
        }
    }

    private fun parseReply(packet: DatagramPacket, into: MutableMap<String, Endpoint>) {
        try {
            val text = String(packet.data, 0, packet.length, Charsets.UTF_8)
            val json = JSONObject(text)
            if (json.optString("aost") != MAGIC) return

            val port = json.optInt("port", 0)
            if (port <= 0) return

            val name = json.optString("name", "AndroidOSCText")
            val version = json.optString("version", "?")
            val reqTok = json.optBoolean("requiresToken", true)

            val ips = LinkedHashSet<String>()
            // Packet source IP is already proven UDP-reachable from PC
            packet.address?.hostAddress?.removePrefix("::ffff:")?.let { ips.add(it) }
            val addrArr = json.optJSONArray("addresses")
            if (addrArr != null) {
                for (i in 0 until addrArr.length()) {
                    val ip = addrArr.optString(i).trim()
                    if (ip.isNotEmpty()) ips.add(ip)
                }
            }

            for (ip in ips) {
                into["$ip:$port"] = Endpoint(ip, port, name, version, reqTok)
            }
        } catch (_: Exception) {}
    }

    private fun broadcastTargets(): List<String> {
        val out = LinkedHashSet<String>()
        out.add("255.255.255.255")
        try {
            for (iface in java.util.Collections.list(java.net.NetworkInterface.getNetworkInterfaces())) {
                if (!iface.isUp || iface.isLoopback) continue
                for (addr in iface.interfaceAddresses) {
                    val b = addr.broadcast ?: continue
                    out.add(b.hostAddress ?: continue)
                }
            }
        } catch (_: Exception) {}
        return out.toList()
    }
}
