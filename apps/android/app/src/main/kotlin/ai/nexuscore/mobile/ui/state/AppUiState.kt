package ai.nexuscore.mobile.ui.state

import ai.nexuscore.mobile.core.models.ApprovalSummary
import ai.nexuscore.mobile.core.models.CliPermissionPreset
import ai.nexuscore.mobile.core.models.FileEntryPlaceholder
import ai.nexuscore.mobile.core.models.LocalRuntimePlaceholderInfo
import ai.nexuscore.mobile.core.models.NotificationPreferences
import ai.nexuscore.mobile.core.models.OverlayPermissionState
import ai.nexuscore.mobile.core.models.OverlayState
import ai.nexuscore.mobile.core.models.PhoneControlAuditRecord
import ai.nexuscore.mobile.core.models.PhoneControlSessionState
import ai.nexuscore.mobile.core.models.PhoneControlStopSource
import ai.nexuscore.mobile.core.models.RuntimeMode
import ai.nexuscore.mobile.core.models.SavedNodePeer
import ai.nexuscore.mobile.core.models.SessionSummary
import ai.nexuscore.mobile.core.models.SystemBridgeMode
import ai.nexuscore.mobile.core.models.SystemBridgeStatus
import ai.nexuscore.mobile.core.models.TaskSummary
import ai.nexuscore.mobile.core.models.UploadTransferPlaceholder

/**
 * 面向 Astra 前端精修的稳定状态契约。
 * UI 层只需消费 [AppUiState] 并调用 [AppActions]，无需直接触碰网络、加密或执行桥规则。
 */
data class AppUiState(
    val localNodeId: String = "",
    val localDisplayName: String = "Android 节点",
    val runtimeMode: RuntimeMode = RuntimeMode.UNSELECTED,
    val selectedNodeId: String? = null,
    val peers: List<SavedNodePeer> = emptyList(),
    val lastScannedQrUri: String? = null,
    val statusBanner: String? = null,
    val sessions: List<SessionSummary> = emptyList(),
    val tasks: List<TaskSummary> = emptyList(),
    val approvals: List<ApprovalSummary> = emptyList(),
    val cliPermissionPreset: CliPermissionPreset = CliPermissionPreset.WORKSPACE,
    val terminalOutputLines: List<String> = listOf(
        "NexusCore CLI 终端占位（阶段 3 接入 PRoot 容器终端，PRoot 本身按计划后置）。",
    ),
    val files: List<FileEntryPlaceholder> = emptyList(),
    val uploads: List<UploadTransferPlaceholder> = emptyList(),
    val externalWorkspaceRevoked: Boolean = false,
    val notifications: NotificationPreferences = NotificationPreferences(),
    val localRuntime: LocalRuntimePlaceholderInfo = LocalRuntimePlaceholderInfo(),
    val activeControlSession: PhoneControlSessionState? = null,
    val overlayState: OverlayState = OverlayState(),
    val userBlocklist: Set<String> = emptySet(),
    val hardBanSamplePackages: List<String> = emptyList(),
    val controlAuditHistory: List<PhoneControlAuditRecord> = emptyList(),
    val bridgeStatus: SystemBridgeStatus = SystemBridgeStatus(),
)

/** 所有 UI 交互回调接口（由 AppContainer 实现，Astra 可直接绑定精修界面）。 */
interface AppActions {
    fun onSelectRuntimeMode(mode: RuntimeMode)
    fun onQrUriScanned(rawUri: String)
    fun onAddManualNode(displayName: String, address: String, port: Int, tls: Boolean)
    fun onReconnectNode(peerId: String)
    fun onRevokeLocalNodeTrust(peerId: String)
    fun onSelectExecutionNode(peerId: String)
    fun onSetCliPermission(preset: CliPermissionPreset)
    fun onRunTerminalCommandPlaceholder(command: String)
    fun onToggleAppDnd(enabled: Boolean)
    fun onMarkNotificationPermission(granted: Boolean)
    fun onSetLocalAutoStart(enabled: Boolean)
    fun onAddBlocklistPackage(packagePattern: String)
    fun onRemoveBlocklistPackage(packagePattern: String)
    fun onUpdateOverlayPermission(permission: OverlayPermissionState)
    fun onApprovePhoneControl(authRequestHash: String, version: Int)
    fun onDenyPhoneControl(reason: String)
    fun onStopPhoneControl(source: PhoneControlStopSource = PhoneControlStopSource.USER_IN_APP_STOP)
    fun onSelectBridgeMode(mode: SystemBridgeMode)
    fun onRecoverBridge()
    fun onDismissStatusBanner()
}
