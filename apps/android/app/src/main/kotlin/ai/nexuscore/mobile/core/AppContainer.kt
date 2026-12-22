package ai.nexuscore.mobile.core

import android.content.Context
import android.os.Build
import ai.nexuscore.mobile.core.bridge.SystemBridgeManager
import ai.nexuscore.mobile.core.control.OverlayController
import ai.nexuscore.mobile.core.control.PhoneControlEngine
import ai.nexuscore.mobile.core.control.ProtocolOverlayController
import ai.nexuscore.mobile.core.models.CliPermissionPreset
import ai.nexuscore.mobile.core.models.NodeConnectUri
import ai.nexuscore.mobile.core.models.NodeConnectionState
import ai.nexuscore.mobile.core.models.NodePairStatus
import ai.nexuscore.mobile.core.models.NodeRole
import ai.nexuscore.mobile.core.models.OverlayPermissionState
import ai.nexuscore.mobile.core.models.PairRequestPayload
import ai.nexuscore.mobile.core.models.PhoneControlStopSource
import ai.nexuscore.mobile.core.models.RuntimeMode
import ai.nexuscore.mobile.core.models.SavedNodePeer
import ai.nexuscore.mobile.core.models.SystemBridgeMode
import ai.nexuscore.mobile.core.network.NodeApiClient
import ai.nexuscore.mobile.core.network.NodeWebSocketClient
import ai.nexuscore.mobile.core.network.ReconnectController
import ai.nexuscore.mobile.core.security.DeviceCredentialStore
import ai.nexuscore.mobile.core.security.FinancialHardBan
import ai.nexuscore.mobile.core.security.InMemoryDeviceCredentialStore
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.UUID

/**
 * Android 端单一依赖装配容器与 [AppActions] 实现。
 *
 * 注意：
 * - 远端模式全程绝不下载 PRoot 系统包或核心。
 * - 节点连接与手机操控授权严格解耦；本地执行桥始终由 [phoneControlEngine] 终审。
 */
class AppContainer(
    @Suppress("UNUSED_PARAMETER") context: Context,
) : AppActions {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    val localNodeId: String = "android_${UUID.randomUUID()}"
    val localDisplayName: String = "${Build.MANUFACTURER.orEmpty()} ${Build.MODEL.orEmpty()}".trim().ifEmpty { "Android 节点" }

    val credentialStore: DeviceCredentialStore = InMemoryDeviceCredentialStore()
    val apiClient: NodeApiClient = NodeApiClient()
    val reconnectController: ReconnectController = ReconnectController()
    val overlayController: OverlayController = ProtocolOverlayController()
    val bridgeManager: SystemBridgeManager = SystemBridgeManager()
    val phoneControlEngine: PhoneControlEngine = PhoneControlEngine(overlayController)
    val wsClient: NodeWebSocketClient = NodeWebSocketClient(
        localNodeId = localNodeId,
        localDisplayName = localDisplayName,
    )

    private val _uiState = MutableStateFlow(
        AppUiState(
            localNodeId = localNodeId,
            localDisplayName = localDisplayName,
            hardBanSamplePackages = FinancialHardBan.HARD_BAN_PACKAGES.sorted().take(12),
            bridgeStatus = bridgeManager.status.value,
        ),
    )
    val uiState: StateFlow<AppUiState> = _uiState.asStateFlow()

    init {
        phoneControlEngine.attachBridgeStatusProvider { bridgeManager.status.value }
        phoneControlEngine.setRemoteStopNotifier { sessionId, source, reason ->
            wsClient.sendStop(sessionId, source.name.lowercase(), reason)
        }

        scope.launch {
            overlayController.state.collect { overlay ->
                _uiState.update { it.copy(overlayState = overlay) }
            }
        }
        scope.launch {
            phoneControlEngine.activeSession.collect { session ->
                _uiState.update { it.copy(activeControlSession = session) }
            }
        }
        scope.launch {
            phoneControlEngine.userBlocklist.collect { list ->
                _uiState.update { it.copy(userBlocklist = list) }
            }
        }
        scope.launch {
            phoneControlEngine.auditHistory.collect { history ->
                _uiState.update { it.copy(controlAuditHistory = history) }
            }
        }
        scope.launch {
            bridgeManager.status.collect { status ->
                _uiState.update { it.copy(bridgeStatus = status) }
            }
        }
        scope.launch {
            wsClient.connectionState.collect { connState ->
                val selectedId = _uiState.value.selectedNodeId
                if (selectedId != null) {
                    _uiState.update { state ->
                        state.copy(
                            peers = state.peers.map { peer ->
                                if (peer.id == selectedId) peer.copy(connectionState = connState) else peer
                            },
                        )
                    }
                }
            }
        }
    }

    fun onAppStarted() {
        val state = _uiState.value
        if (state.runtimeMode == RuntimeMode.REMOTE_DESKTOP || state.runtimeMode == RuntimeMode.REMOTE_SERVER) {
            state.selectedNodeId?.let { onReconnectNode(it) }
        }
    }

    override fun onSelectRuntimeMode(mode: RuntimeMode) {
        val notice = when (mode) {
            RuntimeMode.REMOTE_DESKTOP -> "已切换为连接电脑模式（不下载任何 PRoot 本地包）"
            RuntimeMode.REMOTE_SERVER -> "已切换为连接服务器模式（不下载任何 PRoot 本地包）"
            RuntimeMode.LOCAL_PROOT -> "PRoot 本地运行按计划后置（阶段 2），当前仅保留设置与引导占位，不会自动下载"
            RuntimeMode.UNSELECTED -> null
        }
        _uiState.update { it.copy(runtimeMode = mode, statusBanner = notice) }
    }

    override fun onQrUriScanned(rawUri: String) {
        runCatching { NodeConnectUri.parse(rawUri) }
            .onSuccess { qr ->
                val peer = SavedNodePeer(
                    id = "peer_${qr.nodeId}",
                    nodeId = qr.nodeId,
                    displayName = qr.displayName,
                    role = qr.role,
                    address = qr.address,
                    port = qr.port,
                    tls = qr.tls,
                    trustStatus = NodePairStatus.PENDING,
                    connectionState = NodeConnectionState.CONNECTING,
                )
                _uiState.update { state ->
                    val merged = state.peers.filterNot { it.nodeId == peer.nodeId } + peer
                    state.copy(
                        peers = merged,
                        selectedNodeId = peer.id,
                        lastScannedQrUri = rawUri,
                        statusBanner = "已解析二维码 ${qr.displayName}，正在提交首次配对申请（需被连接节点批准）",
                    )
                }
                scope.launch {
                    val req = apiClient.submitPairRequest(
                        endpoint = qr.endpoint,
                        payload = PairRequestPayload(
                            pairCode = qr.pairCode,
                            nodeId = localNodeId,
                            displayName = localDisplayName,
                            deviceModel = Build.MODEL,
                            osVersion = "Android ${Build.VERSION.RELEASE}",
                        ),
                    )
                    req.onSuccess { json ->
                        val requestId = json["request"]?.jsonObject?.get("id")?.jsonPrimitive?.content
                        val pollToken = json["poll_token"]?.jsonPrimitive?.content
                        _uiState.update {
                            it.copy(
                                statusBanner = "配对申请已提交（ID: ${requestId ?: "-"}），请在桌面端批准（轮询令牌长度: ${pollToken?.length ?: 0}）",
                            )
                        }
                    }.onFailure { err ->
                        _uiState.update {
                            it.copy(
                                peers = it.peers.map { p ->
                                    if (p.id == peer.id) {
                                        p.copy(
                                            connectionState = NodeConnectionState.DISCONNECTED,
                                            lastError = err.message,
                                        )
                                    } else {
                                        p
                                    }
                                },
                                statusBanner = "配对申请失败：${err.message}",
                            )
                        }
                    }
                }
            }
            .onFailure { err ->
                _uiState.update { it.copy(statusBanner = "二维码无效：${err.message}") }
            }
    }

    override fun onAddManualNode(displayName: String, address: String, port: Int, tls: Boolean) {
        if (!NodeConnectUri.isValidHost(address) || port !in 1..65535) {
            _uiState.update { it.copy(statusBanner = "节点地址或端口非法（端口 1..65535，禁止协议头与空格）") }
            return
        }
        val cleanName = displayName.trim().ifEmpty { address.trim() }
        val peer = SavedNodePeer(
            id = "manual_${UUID.randomUUID()}",
            nodeId = "pending_${UUID.randomUUID()}",
            displayName = cleanName,
            role = NodeRole.SERVER,
            address = address.trim(),
            port = port,
            tls = tls,
            trustStatus = NodePairStatus.PENDING,
            connectionState = NodeConnectionState.DISCONNECTED,
        )
        _uiState.update { state ->
            state.copy(
                peers = state.peers + peer,
                selectedNodeId = state.selectedNodeId ?: peer.id,
                statusBanner = "已添加节点「$cleanName」（待配对批准，未假装已连接）",
            )
        }
    }

    override fun onReconnectNode(peerId: String) {
        val peer = _uiState.value.peers.firstOrNull { it.id == peerId } ?: return
        if (peer.trustStatus == NodePairStatus.REVOKED) {
            _uiState.update { it.copy(statusBanner = "节点「${peer.displayName}」信任已撤销，请重新扫码配对并批准") }
            return
        }
        val token = credentialStore.getToken(peer.nodeId)
        if (token == null) {
            val nextAttempt = peer.reconnectAttempt + 1
            val delay = reconnectController.computeDelayMs(peer.reconnectAttempt)
            val nextState = if (delay == null) NodeConnectionState.RETRY_EXHAUSTED else NodeConnectionState.RECONNECTING
            _uiState.update { state ->
                state.copy(
                    peers = state.peers.map {
                        if (it.id == peerId) {
                            it.copy(
                                connectionState = nextState,
                                reconnectAttempt = nextAttempt,
                                lastError = "缺少已批准的设备凭据",
                            )
                        } else {
                            it
                        }
                    },
                    statusBanner = if (delay == null) {
                        "自动重连已达上限，请选择重新配对或切换节点"
                    } else {
                        "尚未完成配对批准；建议 ${delay}ms 后重试（第 $nextAttempt 次）"
                    },
                )
            }
            return
        }
        wsClient.connect(peer, token)
    }

    override fun onRevokeLocalNodeTrust(peerId: String) {
        val peer = _uiState.value.peers.firstOrNull { it.id == peerId } ?: return
        credentialStore.removeToken(peer.nodeId)
        wsClient.disconnect()
        phoneControlEngine.forceStop(
            source = PhoneControlStopSource.PEER_TRUST_REVOKED,
            reason = "用户已在手机端移除节点「${peer.displayName}」的信任",
        )
        _uiState.update { state ->
            state.copy(
                peers = state.peers.map {
                    if (it.id == peerId) {
                        it.copy(
                            trustStatus = NodePairStatus.REVOKED,
                            connectionState = NodeConnectionState.UNTRUSTED,
                        )
                    } else {
                        it
                    }
                },
                statusBanner = "已撤销节点「${peer.displayName}」本地信任，并停止关联手机操控",
            )
        }
    }

    override fun onSelectExecutionNode(peerId: String) {
        _uiState.update { it.copy(selectedNodeId = peerId) }
    }

    override fun onSetCliPermission(preset: CliPermissionPreset) {
        _uiState.update {
            it.copy(
                cliPermissionPreset = preset,
                statusBanner = "CLI 权限档位已设为「${preset.label}」（不会覆盖手机操控任务授权）",
            )
        }
    }

    override fun onRunTerminalCommandPlaceholder(command: String) {
        val trimmed = command.trim()
        if (trimmed.isEmpty()) return
        _uiState.update {
            it.copy(
                terminalOutputLines = it.terminalOutputLines + listOf(
                    "$ $trimmed",
                    "[占位] 本地 PRoot 容器与远端终端会话通道将在阶段 2/3 接入。",
                ),
            )
        }
    }

    override fun onToggleAppDnd(enabled: Boolean) {
        _uiState.update {
            it.copy(
                notifications = it.notifications.copy(appDndEnabled = enabled),
                statusBanner = if (enabled) {
                    "已开启应用内免打扰（不影响权限申请、手机操控授权与金融硬禁）"
                } else {
                    "已关闭应用内免打扰"
                },
            )
        }
    }

    override fun onMarkNotificationPermission(granted: Boolean) {
        _uiState.update {
            it.copy(
                notifications = it.notifications.copy(osPermissionGranted = granted),
                statusBanner = if (granted) "通知权限已就绪" else "缺少通知权限：审批提醒与操控状态通知将受限",
            )
        }
    }

    override fun onSetLocalAutoStart(enabled: Boolean) {
        _uiState.update { it.copy(localRuntime = it.localRuntime.copy(autoStartOnLaunch = enabled)) }
    }

    override fun onAddBlocklistPackage(packagePattern: String) {
        phoneControlEngine.addBlocklistPackage(packagePattern)
    }

    override fun onRemoveBlocklistPackage(packagePattern: String) {
        phoneControlEngine.removeBlocklistPackage(packagePattern)
    }

    override fun onUpdateOverlayPermission(permission: OverlayPermissionState) {
        overlayController.updatePermission(permission)
    }

    override fun onApprovePhoneControl(authRequestHash: String, version: Int) {
        phoneControlEngine.approveActiveSession(authRequestHash, version)
            .onSuccess {
                _uiState.update { it.copy(statusBanner = "已批准当前任务操控，悬浮窗“×”停止按钮已就绪") }
            }
            .onFailure { err ->
                _uiState.update { it.copy(statusBanner = "无法批准操控：${err.message}") }
            }
    }

    override fun onDenyPhoneControl(reason: String) {
        phoneControlEngine.denyActiveSession(reason)
        _uiState.update { it.copy(statusBanner = "已拒绝手机操控请求") }
    }

    override fun onStopPhoneControl(source: PhoneControlStopSource) {
        phoneControlEngine.forceStop(source = source, reason = "用户强制停止手机操控")
        _uiState.update { it.copy(statusBanner = "已强制停止手机操控并取消全部待执行队列") }
    }

    override fun onSelectBridgeMode(mode: SystemBridgeMode) {
        bridgeManager.selectMode(mode)
    }

    override fun onRecoverBridge() {
        bridgeManager.requestAutoRecover()
    }

    override fun onDismissStatusBanner() {
        _uiState.update { it.copy(statusBanner = null) }
    }
}
