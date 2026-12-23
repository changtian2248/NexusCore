package ai.nexuscore.mobile.core.models

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

const val NODE_PROTOCOL_VERSION: Int = 1
const val NODE_URI_SCHEME: String = "nexuscore://pair"
const val NODE_PAIR_POLL_TOKEN_HEADER: String = "x-nexuscore-pair-poll-token"

@Serializable
enum class NodeRole {
    @SerialName("desktop") DESKTOP,
    @SerialName("server") SERVER,
    @SerialName("mobile") MOBILE,
}

@Serializable
enum class NodeDirection {
    @SerialName("inbound") INBOUND,
    @SerialName("outbound") OUTBOUND,
    @SerialName("mutual") MUTUAL,
}

@Serializable
enum class NodePairStatus {
    @SerialName("pending") PENDING,
    @SerialName("approved") APPROVED,
    @SerialName("rejected") REJECTED,
    @SerialName("expired") EXPIRED,
    @SerialName("revoked") REVOKED,
    @SerialName("cancelled") CANCELLED,
}

@Serializable
enum class NodeConnectionState {
    @SerialName("disconnected") DISCONNECTED,
    @SerialName("connecting") CONNECTING,
    @SerialName("reconnecting") RECONNECTING,
    @SerialName("connected") CONNECTED,
    @SerialName("retry_exhausted") RETRY_EXHAUSTED,
    @SerialName("untrusted") UNTRUSTED,
}

@Serializable
data class NodeCapabilities(
    @SerialName("rpc_v1") val rpcV1: Boolean = true,
    @SerialName("events_replay") val eventsReplay: Boolean = true,
    @SerialName("remote_sessions") val remoteSessions: Boolean = false,
    @SerialName("phone_control_bridge") val phoneControlBridge: Boolean = false,
    @SerialName("system_bridge_shizuku") val systemBridgeShizuku: Boolean = false,
    @SerialName("system_bridge_adb") val systemBridgeAdb: Boolean = false,
    @SerialName("proot_runtime") val prootRuntime: Boolean = false,
    @SerialName("file_transfer") val fileTransfer: Boolean = false,
)

@Serializable
data class ReconnectPolicy(
    @SerialName("initial_delay_ms") val initialDelayMs: Long = 1_000L,
    @SerialName("max_delay_ms") val maxDelayMs: Long = 30_000L,
    @SerialName("backoff_multiplier") val backoffMultiplier: Double = 2.0,
    @SerialName("max_retries") val maxRetries: Int = 5,
    @SerialName("jitter_ratio") val jitterRatio: Double = 0.2,
)

/** 与桌面端 @nexuscore/contracts/nodes.ts 对齐的二维码配对载荷。 */
@Serializable
data class NodeQrPayload(
    val v: Int = NODE_PROTOCOL_VERSION,
    @SerialName("node_id") val nodeId: String,
    @SerialName("display_name") val displayName: String,
    val role: NodeRole,
    val address: String,
    val port: Int,
    val tls: Boolean,
    @SerialName("pair_code") val pairCode: String,
    @SerialName("expires_at") val expiresAt: String,
) {
    val endpoint: String
        get() {
            val clean = address.trim().removeSurrounding("[", "]")
            val host = if (clean.contains(":")) "[$clean]" else clean
            return "${if (tls) "https" else "http"}://$host:$port"
        }
}

object NodeConnectUri {
    private val IPV4_OR_HOST_REGEX = Regex("^[a-zA-Z0-9.-]+$")
    private val IPV6_REGEX = Regex("^[0-9a-fA-F:]+(%[a-zA-Z0-9._-]+)?$")

    fun isValidHost(host: String): Boolean {
        val trimmed = host.trim()
        if (trimmed.isEmpty() || trimmed.length > 253) return false
        if (trimmed.contains("://") || trimmed.any { it.isWhitespace() || it in "/@?#\\" }) {
            return false
        }
        val unwrapped = if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
            trimmed.substring(1, trimmed.length - 1)
        } else {
            trimmed
        }
        return if (unwrapped.contains(":")) {
            IPV6_REGEX.matches(unwrapped)
        } else {
            IPV4_OR_HOST_REGEX.matches(unwrapped) && !trimmed.startsWith(".") && !trimmed.endsWith(".")
        }
    }

    fun build(payload: NodeQrPayload): String {
        require(payload.v == NODE_PROTOCOL_VERSION) { "不支持的节点协议版本: ${payload.v}" }
        require(isValidHost(payload.address)) { "节点地址格式非法: ${payload.address}" }
        require(payload.port in 1..65535) { "节点端口非法: ${payload.port}" }
        val roleWire = payload.role.name.lowercase()
        val pairs = listOf(
            "v" to payload.v.toString(),
            "node_id" to payload.nodeId,
            "name" to payload.displayName,
            "role" to roleWire,
            "host" to payload.address,
            "port" to payload.port.toString(),
            "tls" to if (payload.tls) "1" else "0",
            "code" to payload.pairCode,
            "exp" to payload.expiresAt,
        )
        val query = pairs.joinToString("&") { (k, v) ->
            "${encode(k)}=${encode(v)}"
        }
        return "$NODE_URI_SCHEME?$query"
    }

    fun parse(uri: String): NodeQrPayload {
        val trimmed = uri.trim()
        require(trimmed.startsWith("$NODE_URI_SCHEME?")) {
            "二维码格式不支持：需要 $NODE_URI_SCHEME? 开头的直连地址"
        }
        val params = trimmed.substring(NODE_URI_SCHEME.length + 1)
            .split("&")
            .filter { it.contains("=") }
            .associate { part ->
                val idx = part.indexOf('=')
                decode(part.substring(0, idx)) to decode(part.substring(idx + 1))
            }

        val v = params["v"]?.toIntOrNull() ?: error("二维码缺少合法的协议版本 v")
        require(v == NODE_PROTOCOL_VERSION) { "节点协议版本不兼容：收到 v$v，本端支持 v$NODE_PROTOCOL_VERSION" }

        val host = params["host"].orEmpty()
        require(isValidHost(host)) { "二维码中的节点地址非法：$host" }

        val port = params["port"]?.toIntOrNull() ?: error("二维码缺少合法端口")
        require(port in 1..65535) { "二维码端口超出范围：$port" }

        val tlsRaw = params["tls"] ?: error("二维码缺少 tls 参数")
        val tls = when (tlsRaw) {
            "1", "true" -> true
            "0", "false" -> false
            else -> error("二维码 tls 参数非法：$tlsRaw")
        }

        val role = when (params["role"]) {
            "desktop" -> NodeRole.DESKTOP
            "server" -> NodeRole.SERVER
            "mobile" -> NodeRole.MOBILE
            else -> error("二维码节点角色非法：${params["role"]}")
        }

        val nodeId = params["node_id"].orEmpty().ifBlank { error("二维码缺少 node_id") }
        val displayName = params["name"].orEmpty().ifBlank { error("二维码缺少节点名称") }
        val pairCode = params["code"].orEmpty().ifBlank { error("二维码缺少配对码") }
        val expiresAt = params["exp"].orEmpty().ifBlank { error("二维码缺少过期时间") }

        return NodeQrPayload(
            v = v,
            nodeId = nodeId,
            displayName = displayName,
            role = role,
            address = host,
            port = port,
            tls = tls,
            pairCode = pairCode,
            expiresAt = expiresAt,
        )
    }

    private fun encode(value: String): String = URLEncoder.encode(value, StandardCharsets.UTF_8.name())
    private fun decode(value: String): String = URLDecoder.decode(value, StandardCharsets.UTF_8.name())
}

@Serializable
data class SavedNodePeer(
    val id: String,
    @SerialName("node_id") val nodeId: String,
    @SerialName("display_name") val displayName: String,
    val role: NodeRole,
    val address: String,
    val port: Int,
    val tls: Boolean = false,
    @SerialName("trust_status") val trustStatus: NodePairStatus = NodePairStatus.PENDING,
    @SerialName("connection_state") val connectionState: NodeConnectionState = NodeConnectionState.DISCONNECTED,
    @SerialName("reconnect_attempt") val reconnectAttempt: Int = 0,
    @SerialName("last_error") val lastError: String? = null,
    @SerialName("credential_fingerprint") val credentialFingerprint: String? = null,
    @SerialName("last_seen_at") val lastSeenAt: String? = null,
    val capabilities: NodeCapabilities = NodeCapabilities(),
) {
    val endpoint: String
        get() {
            val clean = address.trim().removeSurrounding("[", "]")
            val host = if (clean.contains(":")) "[$clean]" else clean
            return "${if (tls) "https" else "http"}://$host:$port"
        }

    val wsEndpoint: String
        get() = endpoint.replaceFirst("https://", "wss://").replaceFirst("http://", "ws://") + "/node/ws"
}

@Serializable
data class PairRequestPayload(
    @SerialName("pair_code") val pairCode: String,
    @SerialName("node_id") val nodeId: String,
    @SerialName("display_name") val displayName: String,
    val role: NodeRole = NodeRole.MOBILE,
    @SerialName("device_model") val deviceModel: String? = null,
    @SerialName("os_version") val osVersion: String? = null,
    @SerialName("app_version") val appVersion: String? = null,
    val capabilities: NodeCapabilities = NodeCapabilities(
        rpcV1 = true,
        eventsReplay = true,
        phoneControlBridge = true,
    ),
    @SerialName("supported_protocol_versions") val supportedProtocolVersions: List<Int> = listOf(NODE_PROTOCOL_VERSION),
)

@Serializable
data class NodeProtocolError(
    val code: String,
    val message: String,
    val hint: String? = null,
    val retryable: Boolean = false,
)

@Serializable
data class NodeRpcRequestFrame(
    val v: Int = NODE_PROTOCOL_VERSION,
    val kind: String = "rpc.request",
    val id: String,
    val method: String,
    val params: JsonObject = JsonObject(emptyMap()),
    val ts: String,
)

@Serializable
data class NodeRpcResponseFrame(
    val v: Int = NODE_PROTOCOL_VERSION,
    val kind: String = "rpc.response",
    val id: String,
    val ok: Boolean = true,
    val result: JsonObject? = null,
    val ts: String,
)

@Serializable
data class NodeRpcErrorFrame(
    val v: Int = NODE_PROTOCOL_VERSION,
    val kind: String = "rpc.error",
    val id: String,
    val ok: Boolean = false,
    val error: NodeProtocolError,
    val ts: String,
)
