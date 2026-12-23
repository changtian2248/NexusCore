package ai.nexuscore.mobile.core.network

import ai.nexuscore.mobile.core.models.NODE_PROTOCOL_VERSION
import ai.nexuscore.mobile.core.models.NodeCapabilities
import ai.nexuscore.mobile.core.models.NodeConnectionState
import ai.nexuscore.mobile.core.models.SavedNodePeer
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.time.Instant
import java.util.concurrent.TimeUnit

/**
 * /node/ws 双向版本化 WebSocket 传输客户端骨架。
 * 携带 nxd_ 设备凭据与 after_node_seq 游标，支持断线后通过 [ReconnectController] 自动退避重连。
 */
class NodeWebSocketClient(
    private val localNodeId: String,
    private val localDisplayName: String,
    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .pingInterval(30, TimeUnit.SECONDS)
        .build(),
    private val onFrameReceived: (String) -> Unit = {},
) {
    private val _connectionState = MutableStateFlow(NodeConnectionState.DISCONNECTED)
    val connectionState: StateFlow<NodeConnectionState> = _connectionState.asStateFlow()

    private var activeSocket: WebSocket? = null
    private var lastSeq: Long = 0L

    fun connect(peer: SavedNodePeer, deviceToken: String, afterSeq: Long = lastSeq) {
        disconnect()
        lastSeq = afterSeq
        _connectionState.value = NodeConnectionState.CONNECTING
        val request = Request.Builder()
            .url("${peer.wsEndpoint}?after_node_seq=$afterSeq")
            .header("Authorization", "Bearer $deviceToken")
            .build()
        activeSocket = httpClient.newWebSocket(
            request,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    _connectionState.value = NodeConnectionState.CONNECTED
                    val hello = buildJsonObject {
                        put("v", NODE_PROTOCOL_VERSION)
                        put("kind", "node.hello")
                        put("node_id", localNodeId)
                        put("display_name", localDisplayName)
                        put("role", "mobile")
                        put(
                            "supported_protocol_versions",
                            buildJsonArray { add(NODE_PROTOCOL_VERSION) },
                        )
                        put("after_node_seq", lastSeq)
                        put("ts", Instant.now().toString())
                    }.toString()
                    webSocket.send(hello)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    onFrameReceived(text)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    _connectionState.value = if (code == 4003) {
                        NodeConnectionState.UNTRUSTED
                    } else {
                        NodeConnectionState.DISCONNECTED
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    _connectionState.value = NodeConnectionState.DISCONNECTED
                }
            },
        )
    }

    fun sendFrame(rawJson: String): Boolean = activeSocket?.send(rawJson) ?: false

    fun sendStop(sessionId: String, stopSource: String, reason: String): Boolean {
        return sendRpcRequest(
            id = "stop-${System.currentTimeMillis()}",
            method = "phone_control.stop",
            params = buildJsonObject {
                put("session_id", sessionId)
                put("stop_source", stopSource)
                put("reason", reason)
            },
        )
    }

    fun sendRpcRequest(id: String, method: String, params: JsonObject): Boolean {
        val frame = buildJsonObject {
            put("v", NODE_PROTOCOL_VERSION)
            put("kind", "rpc.request")
            put("id", id)
            put("method", method)
            put("params", params)
            put("ts", Instant.now().toString())
        }.toString()
        return sendFrame(frame)
    }

    fun updateCursor(seq: Long) {
        if (seq > lastSeq) lastSeq = seq
    }

    fun disconnect() {
        activeSocket?.close(1000, "client_disconnect")
        activeSocket = null
        _connectionState.value = NodeConnectionState.DISCONNECTED
    }

    fun localCapabilities(): NodeCapabilities = NodeCapabilities(
        rpcV1 = true,
        eventsReplay = true,
        phoneControlBridge = true,
    )
}
