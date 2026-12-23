package ai.nexuscore.mobile.core

import android.content.Context
import android.net.Uri
import android.os.Build
import ai.nexuscore.mobile.core.bridge.SystemBridgeManager
import ai.nexuscore.mobile.core.control.OverlayController
import ai.nexuscore.mobile.core.control.PhoneControlEngine
import ai.nexuscore.mobile.core.control.WindowManagerOverlayController
import ai.nexuscore.mobile.core.files.FileTransferManager
import ai.nexuscore.mobile.core.models.CliPermissionPreset
import ai.nexuscore.mobile.core.models.ExternalFolderMountState
import ai.nexuscore.mobile.core.models.LocalComponentKind
import ai.nexuscore.mobile.core.models.LocalRuntimePlaceholderInfo
import ai.nexuscore.mobile.core.models.NODE_PROTOCOL_VERSION
import ai.nexuscore.mobile.core.models.NodeCapabilities
import ai.nexuscore.mobile.core.models.NodeConnectUri
import ai.nexuscore.mobile.core.models.NodeConnectionState
import ai.nexuscore.mobile.core.models.NodePairStatus
import ai.nexuscore.mobile.core.models.NodeRole
import ai.nexuscore.mobile.core.models.OverlayPermissionState
import ai.nexuscore.mobile.core.models.PairRequestPayload
import ai.nexuscore.mobile.core.models.PhoneAppTarget
import ai.nexuscore.mobile.core.models.PhoneControlActionKind
import ai.nexuscore.mobile.core.models.PhoneControlActionRequest
import ai.nexuscore.mobile.core.models.PhoneControlSessionState
import ai.nexuscore.mobile.core.models.PhoneControlSessionStatus
import ai.nexuscore.mobile.core.models.PhoneControlStopSource
import ai.nexuscore.mobile.core.models.RuntimeMode
import ai.nexuscore.mobile.core.models.SavedNodePeer
import ai.nexuscore.mobile.core.models.SystemBridgeMode
import ai.nexuscore.mobile.core.network.NodeApiClient
import ai.nexuscore.mobile.core.network.NodeWebSocketClient
import ai.nexuscore.mobile.core.network.ReconnectController
import ai.nexuscore.mobile.core.runtime.LocalProotRuntimeManager
import ai.nexuscore.mobile.core.security.CredentialMigrationReport
import ai.nexuscore.mobile.core.security.DeviceCredentialStore
import ai.nexuscore.mobile.core.security.FinancialHardBan
import ai.nexuscore.mobile.core.security.KeystoreDeviceCredentialStore
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.IOException
import java.time.Instant
import java.util.UUID

/**
 * Android 端单一依赖装配容器与 [AppActions] 实现。
 *
 * 安全不变量：
 * - 远端模式（REMOTE_DESKTOP / REMOTE_SERVER）全程绝不检查或下载 PRoot 系统包/核心；
 * - 设备凭据（nxd_）仅由 Android Keystore AES-256-GCM 加密持久化，绝不回退明文；
 * - 节点连接与手机操控授权严格解耦；悬浮窗真实挂载、可拖动、× 立即强停并取消队列。
 */
class AppContainer(
    context: Context,
) : AppActions {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val appPrefs = appContext.getSharedPreferences(APP_PREFS_NAME, Context.MODE_PRIVATE)
    private val json = Json { ignoreUnknownKeys = true }

    val localNodeId: String = loadOrCreateNodeId()
    val localDisplayName: String = "${Build.MANUFACTURER.orEmpty()} ${Build.MODEL.orEmpty()}".trim().ifEmpty { "Android 节点" }

    private var credentialInitError: String? = null
    val credentialStore: DeviceCredentialStore = runCatching {
        KeystoreDeviceCredentialStore.create(appContext)
    }.getOrElse { err ->
        credentialInitError = "Android Keystore 不可用（拒绝回退明文存储）：${err.message}"
        FailClosedCredentialStore(credentialInitError!!)
    }

    val apiClient: NodeApiClient = NodeApiClient()
    val reconnectController: ReconnectController = ReconnectController()
    val overlayController: OverlayController = WindowManagerOverlayController(appContext)
    val bridgeManager: SystemBridgeManager = SystemBridgeManager.create(appContext)
    val phoneControlEngine: PhoneControlEngine = PhoneControlEngine(overlayController)

    private val initialMode = loadSavedRuntimeMode()

    val localRuntimeManager: LocalProotRuntimeManager = LocalProotRuntimeManager.create(appContext) {
        _uiState.value.runtimeMode
    }

    val wsClient: NodeWebSocketClient = NodeWebSocketClient(
        localNodeId = localNodeId,
        localDisplayName = localDisplayName,
        onFrameReceived = { raw -> scope.launch { handleIncomingWsFrame(raw) } },
    )

    val fileTransferManager: FileTransferManager = FileTransferManager(
        scope = scope,
        apiClient = apiClient,
        tokenProvider = { peerNodeId -> credentialStore.getToken(peerNodeId) },
        openUriStream = { uriString ->
            appContext.contentResolver.openInputStream(Uri.parse(uriString))
                ?: throw IOException("无法打开所选文件流 / Cannot open selected file stream")
        },
        onCompletedCallback = { targetDir ->
            onRefreshFiles(targetDir)
        },
    )

    private var pairPollJob: Job? = null
    private var terminalJob: Job? = null

    private val _uiState = MutableStateFlow(
        AppUiState(
            localNodeId = localNodeId,
            localDisplayName = localDisplayName,
            runtimeMode = initialMode,
            hardBanSamplePackages = FinancialHardBan.HARD_BAN_PACKAGES.sorted().take(12),
            bridgeStatus = bridgeManager.status.value,
            localRuntimeState = localRuntimeManager.state.value,
            credentialMigration = credentialStore.migrationReport(),
            externalFolderMount = loadSavedExternalFolder(),
            statusBanner = credentialInitError ?: buildMigrationNotice(credentialStore.migrationReport()),
        ),
    )
    val uiState: StateFlow<AppUiState> = _uiState.asStateFlow()

    init {
        phoneControlEngine.attachBridgeStatusProvider { bridgeManager.status.value }
        phoneControlEngine.setRemoteStopNotifier { sessionId, source, reason ->
            wsClient.sendStop(sessionId, source.name.lowercase(), reason)
        }
        bridgeManager.setOnStatusChangedListener { bridgeStatus ->
            pushBridgeStateOverWs(bridgeStatus)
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
            phoneControlEngine.pendingExternalAction.collect { action ->
                _uiState.update { it.copy(pendingExternalAction = action) }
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
            bridgeManager.lastProbeReport.collect { report ->
                _uiState.update { it.copy(bridgeProbeReport = report) }
            }
        }
        scope.launch {
            localRuntimeManager.state.collect { runtimeState ->
                _uiState.update {
                    it.copy(
                        localRuntimeState = runtimeState,
                        localRuntime = LocalRuntimePlaceholderInfo(
                            installedRootfsVersion = runtimeState.rootfs.installedVersion,
                            installedCoreVersion = runtimeState.core.installedVersion,
                            autoStartOnLaunch = runtimeState.autoStartOnLaunch,
                            deferredNotice = runtimeState.unverifiedNotice,
                        ),
                    )
                }
            }
        }
        scope.launch {
            fileTransferManager.uploads.collect { transfers ->
                _uiState.update { it.copy(uploads = transfers) }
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
                if (connState == NodeConnectionState.CONNECTED) {
                    onRefreshNodeData()
                    onRefreshFiles(_uiState.value.filesCurrentPath)
                    pushBridgeStateOverWs(bridgeManager.status.value)
                    pushOverlayStateOverWs()
                }
            }
        }
    }

    fun onAppStarted() {
        onRefreshSystemPermissions()
        val state = _uiState.value
        when (state.runtimeMode) {
            RuntimeMode.REMOTE_DESKTOP, RuntimeMode.REMOTE_SERVER -> {
                // 远程模式绝不触发 PRoot 检查或下载
                state.selectedNodeId?.let { onReconnectNode(it) }
            }
            RuntimeMode.LOCAL_PROOT -> {
                localRuntimeManager.onAppStartedIfLocal()
            }
            RuntimeMode.UNSELECTED -> Unit
        }
    }

    override fun onRefreshSystemPermissions() {
        overlayController.refreshPermission()
        verifyExternalFolderPermission()
        bridgeManager.probeNow()
        pushOverlayStateOverWs()
    }

    override fun onSelectRuntimeMode(mode: RuntimeMode) {
        appPrefs.edit().putString(KEY_RUNTIME_MODE, mode.name).apply()
        if (mode != RuntimeMode.LOCAL_PROOT) {
            localRuntimeManager.cancelDownload()
            localRuntimeManager.stopEngine()
        } else {
            localRuntimeManager.refreshProbe()
        }
        val notice = when (mode) {
            RuntimeMode.REMOTE_DESKTOP -> "已切换为连接电脑模式（绝不下载任何 PRoot 本地包） / Switched to Desktop mode"
            RuntimeMode.REMOTE_SERVER -> "已切换为连接服务器模式（绝不下载任何 PRoot 本地包） / Switched to Server mode"
            RuntimeMode.LOCAL_PROOT -> "已切换为 PRoot 本地运行模式（仅在此模式按需检查与下载；当前 APK 未预置 libproot.so） / Switched to Local PRoot mode"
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
                pairPollJob?.cancel()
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
                    req.onSuccess { jsonBody ->
                        val requestId = jsonBody["request"]?.jsonObject?.get("id")?.jsonPrimitive?.content
                        val pollToken = jsonBody["poll_token"]?.jsonPrimitive?.content
                        _uiState.update {
                            it.copy(
                                statusBanner = "配对申请已提交，等待对方节点批准… / Pair request sent, awaiting approval",
                            )
                        }
                        if (!requestId.isNullOrBlank() && !pollToken.isNullOrBlank()) {
                            startPairPolling(peer, requestId, pollToken)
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

    private fun startPairPolling(peer: SavedNodePeer, requestId: String, pollToken: String) {
        pairPollJob?.cancel()
        pairPollJob = scope.launch {
            repeat(60) {
                delay(2_000L)
                val poll = apiClient.pollPairStatus(peer.endpoint, requestId, pollToken)
                poll.onSuccess { body ->
                    val status = body["request"]?.jsonObject?.get("status")?.jsonPrimitive?.content
                        ?: body["status"]?.jsonPrimitive?.content
                    val token = body["device_token"]?.jsonPrimitive?.content
                    when (status) {
                        "approved" -> {
                            if (!token.isNullOrBlank()) {
                                val saved = runCatching { credentialStore.saveToken(peer.nodeId, token) }
                                if (saved.isFailure) {
                                    _uiState.update {
                                        it.copy(
                                            statusBanner = "配对已批准，但设备凭据无法安全存入 Keystore：${saved.exceptionOrNull()?.message}",
                                        )
                                    }
                                    return@launch
                                }
                            }
                            val approvedPeer = peer.copy(
                                trustStatus = NodePairStatus.APPROVED,
                                connectionState = NodeConnectionState.CONNECTING,
                                lastError = null,
                            )
                            _uiState.update { state ->
                                state.copy(
                                    peers = state.peers.map { if (it.id == peer.id) approvedPeer else it },
                                    statusBanner = "配对已批准，凭据已加密存入 Keystore，正在建立连接… / Approved & stored in Keystore",
                                )
                            }
                            val activeToken = token?.takeIf { it.isNotBlank() } ?: credentialStore.getToken(peer.nodeId)
                            if (!activeToken.isNullOrBlank()) {
                                wsClient.connect(approvedPeer, activeToken)
                            }
                            return@launch
                        }
                        "rejected", "expired", "cancelled" -> {
                            val pairStatus = when (status) {
                                "rejected" -> NodePairStatus.REJECTED
                                "expired" -> NodePairStatus.EXPIRED
                                else -> NodePairStatus.CANCELLED
                            }
                            _uiState.update { state ->
                                state.copy(
                                    peers = state.peers.map {
                                        if (it.id == peer.id) {
                                            it.copy(
                                                trustStatus = pairStatus,
                                                connectionState = NodeConnectionState.DISCONNECTED,
                                            )
                                        } else {
                                            it
                                        }
                                    },
                                    statusBanner = "配对请求状态：$status",
                                )
                            }
                            return@launch
                        }
                    }
                }
            }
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
            val delayMs = reconnectController.computeDelayMs(peer.reconnectAttempt)
            val nextState = if (delayMs == null) NodeConnectionState.RETRY_EXHAUSTED else NodeConnectionState.RECONNECTING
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
                    statusBanner = if (delayMs == null) {
                        "自动重连已达上限，请选择重新配对或切换节点"
                    } else {
                        "尚未完成配对批准；建议 ${delayMs}ms 后重试（第 $nextAttempt 次）"
                    },
                )
            }
            return
        }
        wsClient.connect(peer, token)
    }

    override fun onRevokeLocalNodeTrust(peerId: String) {
        val peer = _uiState.value.peers.firstOrNull { it.id == peerId } ?: return
        pairPollJob?.cancel()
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
        _uiState.update {
            it.copy(
                selectedNodeId = peerId,
                files = emptyList(),
                filesCurrentPath = "",
                filesError = null,
                filePreview = null,
            )
        }
        onRefreshNodeData()
        onRefreshFiles("")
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
        onExecuteTerminalCommand(command)
    }

    override fun onExecuteTerminalCommand(command: String) {
        val trimmed = command.trim()
        if (trimmed.isEmpty()) return
        val state = _uiState.value

        if (state.runtimeMode == RuntimeMode.LOCAL_PROOT) {
            terminalJob?.cancel()
            appendTerminalLines(listOf("[local:${state.terminalCwd.ifEmpty { "/root" }}] $ $trimmed"))
            _uiState.update { it.copy(terminalRunning = true) }
            terminalJob = scope.launch {
                try {
                    val res = localRuntimeManager.execCommandAsync(trimmed)
                    res.onSuccess { out ->
                        val lines = buildList {
                            if (out.stdout.isNotBlank()) addAll(out.stdout.trimEnd('\n').lines())
                            if (out.stderr.isNotBlank()) addAll(out.stderr.trimEnd('\n').lines().map { "[stderr] $it" })
                            if (out.timedOut) add("[超时已终止 / Timed out]")
                            if (out.truncated) add("[输出已截断至 64KB / Output truncated]")
                            add("[exit ${out.exitCode}]")
                        }
                        appendTerminalLines(lines)
                        _uiState.update { it.copy(terminalCwd = out.cwd, terminalRunning = false) }
                    }.onFailure { err ->
                        appendTerminalLines(listOf("[本地引擎不可用 / Local engine unavailable] ${err.message}"))
                        _uiState.update { it.copy(terminalRunning = false) }
                    }
                } catch (cancel: CancellationException) {
                    appendTerminalLines(listOf("[已取消本地命令等待 / Cancelled]"))
                    _uiState.update { it.copy(terminalRunning = false) }
                    throw cancel
                }
            }
            return
        }

        val peer = activeConnectedPeer()
        if (peer == null) {
            appendTerminalLines(listOf("$ $trimmed", "[错误 / Error] 尚未连接可信远程节点 / No connected trusted node"))
            return
        }
        val token = credentialStore.getToken(peer.nodeId)
        if (token.isNullOrBlank()) {
            appendTerminalLines(listOf("$ $trimmed", "[错误 / Error] 缺少设备凭据 / Missing device credential"))
            return
        }

        terminalJob?.cancel()
        appendTerminalLines(listOf("[${peer.displayName}:${state.terminalCwd.ifEmpty { "/" }}] $ $trimmed"))
        _uiState.update { it.copy(terminalRunning = true) }

        terminalJob = scope.launch {
            try {
                val res = apiClient.execTerminal(
                    endpoint = peer.endpoint,
                    deviceToken = token,
                    command = trimmed,
                    cwd = state.terminalCwd,
                    permissionPreset = state.cliPermissionPreset.wireName,
                )
                res.onSuccess { exec ->
                    val lines = buildList {
                        if (exec.stdout.isNotBlank()) addAll(exec.stdout.trimEnd('\n').lines())
                        if (exec.stderr.isNotBlank()) addAll(exec.stderr.trimEnd('\n').lines().map { "[stderr] $it" })
                        if (exec.timedOut) add("[超时已终止 / Timed out]")
                        if (exec.truncated) add("[输出已截断至 64KB / Output truncated]")
                        add("[exit ${exec.exitCode}]")
                    }
                    appendTerminalLines(lines)
                    _uiState.update { it.copy(terminalCwd = exec.cwd, terminalRunning = false) }
                }.onFailure { err ->
                    appendTerminalLines(listOf("[RPC 错误 / RPC Error] ${err.message}"))
                    _uiState.update { it.copy(terminalRunning = false) }
                }
            } catch (cancel: CancellationException) {
                appendTerminalLines(listOf("[已取消本地等待；远端若已启动则按服务端超时结束 / Cancelled locally]"))
                _uiState.update { it.copy(terminalRunning = false) }
                throw cancel
            }
        }
    }

    override fun onCancelTerminalCommand() {
        terminalJob?.cancel()
        terminalJob = null
        _uiState.update { it.copy(terminalRunning = false) }
    }

    override fun onClearTerminalOutput() {
        _uiState.update { it.copy(terminalOutputLines = emptyList()) }
    }

    override fun onRefreshFiles(path: String) {
        val peer = activeConnectedPeer() ?: return
        val token = credentialStore.getToken(peer.nodeId) ?: return
        _uiState.update { it.copy(filesLoading = true, filesError = null, filesCurrentPath = path) }
        scope.launch {
            apiClient.listFiles(peer.endpoint, token, path)
                .onSuccess { entries ->
                    _uiState.update {
                        it.copy(
                            files = entries,
                            filesLoading = false,
                            filesError = null,
                            filesCurrentPath = path,
                        )
                    }
                }
                .onFailure { err ->
                    _uiState.update {
                        it.copy(
                            filesLoading = false,
                            filesError = err.message ?: "读取文件列表失败 / Failed to list files",
                        )
                    }
                }
        }
    }

    override fun onPreviewFile(path: String) {
        val peer = activeConnectedPeer() ?: return
        val token = credentialStore.getToken(peer.nodeId) ?: return
        scope.launch {
            apiClient.readFilePreview(peer.endpoint, token, path)
                .onSuccess { preview ->
                    _uiState.update { it.copy(filePreview = preview) }
                }
                .onFailure { err ->
                    _uiState.update { it.copy(statusBanner = "预览失败：${err.message}") }
                }
        }
    }

    override fun onDismissFilePreview() {
        _uiState.update { it.copy(filePreview = null) }
    }

    override fun onCreateDirectory(path: String) {
        val peer = activeConnectedPeer() ?: return
        val token = credentialStore.getToken(peer.nodeId) ?: return
        scope.launch {
            apiClient.createDirectory(peer.endpoint, token, path)
                .onSuccess {
                    _uiState.update { it.copy(statusBanner = "已创建目录：$path") }
                    onRefreshFiles(_uiState.value.filesCurrentPath)
                }
                .onFailure { err ->
                    _uiState.update { it.copy(statusBanner = "创建目录失败：${err.message}") }
                }
        }
    }

    override fun onDeleteFile(path: String) {
        val peer = activeConnectedPeer() ?: return
        val token = credentialStore.getToken(peer.nodeId) ?: return
        scope.launch {
            apiClient.deleteFile(peer.endpoint, token, path)
                .onSuccess {
                    _uiState.update { it.copy(statusBanner = "已删除：$path") }
                    onRefreshFiles(_uiState.value.filesCurrentPath)
                }
                .onFailure { err ->
                    _uiState.update { it.copy(statusBanner = "删除失败：${err.message}") }
                }
        }
    }

    override fun onUploadFile(peer: SavedNodePeer, uriString: String, fileName: String, sizeBytes: Long) {
        fileTransferManager.enqueueUpload(
            peer = peer,
            uriString = uriString,
            fileName = fileName,
            targetDir = _uiState.value.filesCurrentPath,
            sizeBytes = sizeBytes,
        )
    }

    override fun onRetryUpload(uploadId: String) {
        fileTransferManager.retryUpload(uploadId)
    }

    override fun onCancelUpload(uploadId: String) {
        fileTransferManager.cancelUpload(uploadId)
    }

    override fun onMountExternalFolder(uriString: String, displayName: String, permissionValid: Boolean) {
        appPrefs.edit()
            .putString(KEY_EXT_FOLDER_URI, uriString)
            .putString(KEY_EXT_FOLDER_NAME, displayName)
            .apply()
        _uiState.update {
            it.copy(
                externalFolderMount = ExternalFolderMountState(
                    uriString = uriString,
                    displayName = displayName,
                    permissionValid = permissionValid,
                ),
                externalWorkspaceRevoked = !permissionValid,
                statusBanner = "已记录 SAF 外部目录授权「$displayName」（注意：真 PRoot --bind 挂载未实现/未验证）",
            )
        }
    }

    override fun onClearExternalFolder() {
        appPrefs.edit().remove(KEY_EXT_FOLDER_URI).remove(KEY_EXT_FOLDER_NAME).apply()
        _uiState.update { it.copy(externalFolderMount = null, externalWorkspaceRevoked = false) }
    }

    override fun onRefreshNodeData() {
        val peer = activeConnectedPeer() ?: return
        val token = credentialStore.getToken(peer.nodeId) ?: return
        scope.launch {
            apiClient.listSessions(peer.endpoint, token, peer.displayName).onSuccess { list ->
                _uiState.update { it.copy(sessions = list) }
            }
            apiClient.listTasks(peer.endpoint, token, peer.displayName).onSuccess { list ->
                _uiState.update { it.copy(tasks = list) }
            }
            apiClient.listApprovals(peer.endpoint, token, peer.displayName).onSuccess { list ->
                _uiState.update { it.copy(approvals = list) }
            }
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
        localRuntimeManager.setAutoStartOnLaunch(enabled)
    }

    override fun onSetLocalManifestUrl(url: String) {
        localRuntimeManager.setManifestUrl(url)
    }

    override fun onCheckLocalRuntimeUpdates() {
        if (_uiState.value.runtimeMode != RuntimeMode.LOCAL_PROOT) {
            _uiState.update {
                it.copy(statusBanner = "远程模式下禁止检查或下载 PRoot 组件 / Blocked in remote mode")
            }
            return
        }
        scope.launch {
            localRuntimeManager.checkForUpdates()
                .onSuccess {
                    _uiState.update { it.copy(statusBanner = "已完成组件版本检查，请由你决定是否下载或更新") }
                }
                .onFailure { err ->
                    _uiState.update { it.copy(statusBanner = "检查更新失败：${err.message}") }
                }
        }
    }

    override fun onDownloadLocalComponent(kind: LocalComponentKind) {
        if (_uiState.value.runtimeMode != RuntimeMode.LOCAL_PROOT) {
            _uiState.update {
                it.copy(statusBanner = "远程模式下禁止下载 PRoot 组件 / Downloads blocked in remote mode")
            }
            return
        }
        scope.launch {
            localRuntimeManager.downloadAndInstall(kind)
                .onSuccess {
                    _uiState.update { it.copy(statusBanner = "${kind.labelZh} 下载与 SHA-256 校验安装完成") }
                }
                .onFailure { err ->
                    if (err !is CancellationException) {
                        _uiState.update { it.copy(statusBanner = "${kind.labelZh} 下载/校验未完成：${err.message}") }
                    }
                }
        }
    }

    override fun onSkipLocalComponentUpdate(kind: LocalComponentKind) {
        localRuntimeManager.skipAvailableUpdate(kind)
        _uiState.update { it.copy(statusBanner = "已跳过 ${kind.labelZh} 当前更新 / Skipped update") }
    }

    override fun onCancelLocalDownload() {
        localRuntimeManager.cancelDownload()
    }

    override fun onStartLocalEngine() {
        localRuntimeManager.startEngine()
            .onFailure { err ->
                _uiState.update { it.copy(statusBanner = "本地引擎未启动：${err.message}") }
            }
    }

    override fun onStopLocalEngine() {
        localRuntimeManager.stopEngine()
    }

    override fun onRefreshLocalProbe() {
        localRuntimeManager.refreshProbe()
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
        overlayController.refreshPermission()
        val beforeSession = phoneControlEngine.activeSession.value
        phoneControlEngine.approveActiveSession(authRequestHash, version)
            .onSuccess { approved ->
                pushOverlayStateOverWs()
                wsClient.sendRpcRequest(
                    id = "auth-ok-${System.currentTimeMillis()}",
                    method = "phone_control.auth_response",
                    params = buildJsonObject {
                        put("session_id", approved.sessionId)
                        put("decision", "approve")
                        put("auth_request_hash", authRequestHash)
                        put("version", version)
                        put("overlay_permission", overlayController.state.value.permission.name.lowercase())
                        put("overlay_visible", overlayController.state.value.visible)
                    },
                )
                _uiState.update { it.copy(statusBanner = "已批准当前任务操控，跨应用可拖动悬浮窗“×”已就绪") }
            }
            .onFailure { err ->
                if (beforeSession != null) pushOverlayStateOverWs()
                _uiState.update { it.copy(statusBanner = "无法批准操控：${err.message}") }
            }
    }

    override fun onDenyPhoneControl(reason: String) {
        val denied = phoneControlEngine.denyActiveSession(reason)
        if (denied != null) {
            wsClient.sendRpcRequest(
                id = "auth-deny-${System.currentTimeMillis()}",
                method = "phone_control.auth_response",
                params = buildJsonObject {
                    put("session_id", denied.sessionId)
                    put("decision", "deny")
                    put("auth_request_hash", denied.authRequestHash)
                    put("version", (denied.version - 1).coerceAtLeast(1))
                    put("reason", reason)
                },
            )
        }
        _uiState.update { it.copy(statusBanner = "已拒绝手机操控请求") }
    }

    override fun onConfirmExternalAction(sessionId: String, actionId: String, approved: Boolean, reason: String) {
        phoneControlEngine.confirmExternalAction(sessionId, actionId, approved, reason)
            .onSuccess {
                wsClient.sendRpcRequest(
                    id = "ext-confirm-${System.currentTimeMillis()}",
                    method = "phone_control.confirm_external",
                    params = buildJsonObject {
                        put("session_id", sessionId)
                        put("action_id", actionId)
                        put("decision", if (approved) "approve" else "deny")
                        put("reason", reason)
                    },
                )
                _uiState.update {
                    it.copy(
                        statusBanner = if (approved) "已确认本次对外动作" else "已拒绝本次对外动作",
                    )
                }
            }
            .onFailure { err ->
                _uiState.update { it.copy(statusBanner = "对外动作确认失败：${err.message}") }
            }
    }

    override fun onStopPhoneControl(source: PhoneControlStopSource) {
        phoneControlEngine.forceStop(source = source, reason = "用户强制停止手机操控")
        pushOverlayStateOverWs()
        _uiState.update { it.copy(statusBanner = "已强制停止手机操控并取消全部待执行队列") }
    }

    override fun onSelectBridgeMode(mode: SystemBridgeMode) {
        bridgeManager.selectMode(mode)
    }

    override fun onRecoverBridge() {
        bridgeManager.requestAutoRecover()
    }

    override fun onProbeBridge() {
        val report = bridgeManager.probeNow()
        if (report != null) {
            _uiState.update { it.copy(statusBanner = "${report.summaryZh} / ${report.summaryEn}") }
        }
    }

    override fun onDismissStatusBanner() {
        _uiState.update { it.copy(statusBanner = null) }
    }

    private fun handleIncomingWsFrame(raw: String) {
        val obj = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return
        val kind = obj["kind"]?.jsonPrimitive?.content ?: return
        if (kind == "node.welcome") {
            val serverCaps = obj["server_node"]?.jsonObject?.get("capabilities")?.jsonObject
            if (serverCaps != null) {
                val parsedCaps = NodeCapabilities(
                    rpcV1 = serverCaps["rpc_v1"]?.jsonPrimitive?.booleanOrNull ?: true,
                    eventsReplay = serverCaps["events_replay"]?.jsonPrimitive?.booleanOrNull ?: true,
                    remoteSessions = serverCaps["remote_sessions"]?.jsonPrimitive?.booleanOrNull ?: false,
                    phoneControlBridge = serverCaps["phone_control_bridge"]?.jsonPrimitive?.booleanOrNull ?: false,
                    systemBridgeShizuku = serverCaps["system_bridge_shizuku"]?.jsonPrimitive?.booleanOrNull ?: false,
                    systemBridgeAdb = serverCaps["system_bridge_adb"]?.jsonPrimitive?.booleanOrNull ?: false,
                    prootRuntime = serverCaps["proot_runtime"]?.jsonPrimitive?.booleanOrNull ?: false,
                    fileTransfer = serverCaps["file_transfer"]?.jsonPrimitive?.booleanOrNull ?: false,
                )
                val selectedId = _uiState.value.selectedNodeId
                if (selectedId != null) {
                    _uiState.update { state ->
                        state.copy(
                            peers = state.peers.map {
                                if (it.id == selectedId) it.copy(capabilities = parsedCaps) else it
                            },
                        )
                    }
                }
            }
            return
        }
        if (kind != "rpc.request") return
        val reqId = obj["id"]?.jsonPrimitive?.content ?: return
        val method = obj["method"]?.jsonPrimitive?.content ?: return
        val params = obj["params"]?.jsonObject ?: JsonObject(emptyMap())

        when (method) {
            "node.ping" -> {
                sendRpcOk(reqId, buildJsonObject { put("ok", true); put("ts", Instant.now().toString()) })
            }
            "phone_control.request_auth" -> {
                val sessionId = params["session_id"]?.jsonPrimitive?.content ?: return
                val taskId = params["task_id"]?.jsonPrimitive?.content.orEmpty()
                val initiatingNode = params["initiating_node_id"]?.jsonPrimitive?.content.orEmpty()
                val peerId = params["peer_id"]?.jsonPrimitive?.content.orEmpty()
                val purpose = params["purpose"]?.jsonPrimitive?.content.orEmpty()
                val hash = params["auth_request_hash"]?.jsonPrimitive?.content.orEmpty()
                val version = params["version"]?.jsonPrimitive?.intOrNull ?: 1
                phoneControlEngine.onIncomingAuthRequest(
                    PhoneControlSessionState(
                        sessionId = sessionId,
                        taskId = taskId,
                        initiatingNodeId = initiatingNode,
                        peerId = peerId,
                        purpose = purpose,
                        status = PhoneControlSessionStatus.AWAITING_AUTH,
                        version = version,
                        authRequestHash = hash,
                        harnessPermissionPreset = params["harness_permission_preset"]?.jsonPrimitive?.content,
                    ),
                )
                _uiState.update { it.copy(statusBanner = "收到手机操控授权请求：$purpose（请前往审批页决定）") }
                sendRpcOk(reqId, buildJsonObject { put("accepted", true); put("status", "awaiting_auth") })
            }
            "phone_control.submit_action" -> {
                val actionId = params["action_id"]?.jsonPrimitive?.content ?: return
                val sessionId = params["session_id"]?.jsonPrimitive?.content ?: return
                val seq = params["seq"]?.jsonPrimitive?.intOrNull ?: 1
                val kindWire = params["kind"]?.jsonPrimitive?.content.orEmpty().uppercase()
                val kindEnum = runCatching { PhoneControlActionKind.valueOf(kindWire) }.getOrElse {
                    sendRpcOk(reqId, buildJsonObject { put("accepted", false); put("message", "不支持的动作类型：$kindWire") })
                    return
                }
                val targetObj = params["target"]?.jsonObject
                val res = phoneControlEngine.evaluateAndEnqueue(
                    PhoneControlActionRequest(
                        actionId = actionId,
                        sessionId = sessionId,
                        seq = seq,
                        kind = kindEnum,
                        target = PhoneAppTarget(
                            packageName = targetObj?.get("package_name")?.jsonPrimitive?.content,
                            appLabel = targetObj?.get("app_label")?.jsonPrimitive?.content,
                            componentName = targetObj?.get("component_name")?.jsonPrimitive?.content,
                            category = targetObj?.get("category")?.jsonPrimitive?.content,
                        ),
                        summary = params["summary"]?.jsonPrimitive?.content.orEmpty(),
                    ),
                )
                sendRpcOk(
                    reqId,
                    buildJsonObject {
                        put("accepted", res.accepted)
                        put("status", res.status.name.lowercase())
                        res.rejectReason?.let { put("reject_reason", it.name.lowercase()) }
                        res.message?.let { put("message", it) }
                    },
                )
            }
            "phone_control.stop" -> {
                val sessionId = params["session_id"]?.jsonPrimitive?.content
                val reason = params["reason"]?.jsonPrimitive?.content ?: "远端请求停止"
                phoneControlEngine.forceStop(
                    sessionId = sessionId,
                    source = PhoneControlStopSource.REMOTE_STOP,
                    reason = reason,
                )
                sendRpcOk(reqId, buildJsonObject { put("stopped", true) })
            }
        }
    }

    private fun pushBridgeStateOverWs(status: ai.nexuscore.mobile.core.models.SystemBridgeStatus) {
        if (activeConnectedPeer() == null) return
        wsClient.sendRpcRequest(
            id = "bridge-${System.currentTimeMillis()}",
            method = "phone_control.bridge_state",
            params = buildJsonObject {
                put("mode", status.mode.name.lowercase())
                put("state", status.state.name.lowercase())
                put("capabilities", buildJsonArray { status.capabilities.forEach { add(JsonPrimitive(it.name.lowercase())) } })
                put("unsupported_capabilities", buildJsonArray { status.unsupportedCapabilities.forEach { add(JsonPrimitive(it.name.lowercase())) } })
                put("auto_recover_attempt", status.autoRecoverAttempt)
                status.errorReason?.let { put("error_reason", it) }
            },
        )
    }

    private fun pushOverlayStateOverWs() {
        if (activeConnectedPeer() == null) return
        val ov = overlayController.state.value
        wsClient.sendRpcRequest(
            id = "overlay-${System.currentTimeMillis()}",
            method = "phone_control.overlay_state",
            params = buildJsonObject {
                put("permission", ov.permission.name.lowercase())
                put("visible", ov.visible)
                put("draggable", ov.draggable)
                put("showing_stop_button", ov.showingStopButton)
                ov.activeSessionId?.let { put("active_session_id", it) }
                ov.reason?.let { put("reason", it) }
            },
        )
    }

    private fun sendRpcOk(id: String, result: JsonObject) {
        val frame = buildJsonObject {
            put("v", NODE_PROTOCOL_VERSION)
            put("kind", "rpc.response")
            put("id", id)
            put("ok", true)
            put("result", result)
            put("ts", Instant.now().toString())
        }.toString()
        wsClient.sendFrame(frame)
    }

    private fun activeConnectedPeer(): SavedNodePeer? {
        val state = _uiState.value
        val peer = state.peers.firstOrNull { it.id == state.selectedNodeId } ?: return null
        return if (peer.trustStatus == NodePairStatus.APPROVED &&
            peer.connectionState == NodeConnectionState.CONNECTED
        ) {
            peer
        } else {
            null
        }
    }

    private fun appendTerminalLines(lines: List<String>) {
        _uiState.update { state ->
            state.copy(terminalOutputLines = (state.terminalOutputLines + lines).takeLast(500))
        }
    }

    private fun loadOrCreateNodeId(): String {
        val existing = appPrefs.getString(KEY_LOCAL_NODE_ID, null)
        if (!existing.isNullOrBlank()) return existing
        val created = "android_${UUID.randomUUID()}"
        appPrefs.edit().putString(KEY_LOCAL_NODE_ID, created).apply()
        return created
    }

    private fun loadSavedRuntimeMode(): RuntimeMode {
        val raw = appPrefs.getString(KEY_RUNTIME_MODE, null) ?: return RuntimeMode.UNSELECTED
        return runCatching { RuntimeMode.valueOf(raw) }.getOrDefault(RuntimeMode.UNSELECTED)
    }

    private fun loadSavedExternalFolder(): ExternalFolderMountState? {
        val uri = appPrefs.getString(KEY_EXT_FOLDER_URI, null) ?: return null
        val name = appPrefs.getString(KEY_EXT_FOLDER_NAME, null) ?: "外部目录"
        val valid = hasPersistedTreePermission(uri)
        return ExternalFolderMountState(uriString = uri, displayName = name, permissionValid = valid)
    }

    private fun verifyExternalFolderPermission() {
        val mount = _uiState.value.externalFolderMount ?: return
        val valid = hasPersistedTreePermission(mount.uriString)
        if (mount.permissionValid != valid || _uiState.value.externalWorkspaceRevoked == valid) {
            _uiState.update {
                it.copy(
                    externalFolderMount = mount.copy(permissionValid = valid),
                    externalWorkspaceRevoked = !valid,
                )
            }
        }
    }

    private fun hasPersistedTreePermission(uriString: String): Boolean {
        return runCatching {
            appContext.contentResolver.persistedUriPermissions.any {
                it.uri.toString() == uriString && it.isReadPermission
            }
        }.getOrDefault(false)
    }

    private fun buildMigrationNotice(report: CredentialMigrationReport): String? = when {
        report.failedCount > 0 -> "部分旧版明文凭据迁移至 Keystore 失败（${report.failedCount} 条），未删除未迁移条目：${report.errorMessage.orEmpty()}"
        report.migratedCount > 0 -> "已将 ${report.migratedCount} 条旧版凭据迁移至 Android Keystore 并清除明文"
        else -> null
    }

    private class FailClosedCredentialStore(private val reason: String) : DeviceCredentialStore {
        override fun getToken(peerNodeId: String): String? = null
        override fun saveToken(peerNodeId: String, token: String) {
            error(reason)
        }
        override fun removeToken(peerNodeId: String) = Unit
        override fun clearAll() = Unit
        override fun migrationReport(): CredentialMigrationReport =
            CredentialMigrationReport(backedByKeystore = false, errorMessage = reason)
    }

    companion object {
        private const val APP_PREFS_NAME = "nexuscore_app_prefs"
        private const val KEY_LOCAL_NODE_ID = "local_node_id"
        private const val KEY_RUNTIME_MODE = "runtime_mode"
        private const val KEY_EXT_FOLDER_URI = "external_folder_uri"
        private const val KEY_EXT_FOLDER_NAME = "external_folder_name"
    }
}
