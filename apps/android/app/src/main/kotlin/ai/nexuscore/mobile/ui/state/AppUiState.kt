package ai.nexuscore.mobile.ui.state

import ai.nexuscore.mobile.core.bridge.SystemBridgeProbeReport
import ai.nexuscore.mobile.core.models.ApprovalSummary
import ai.nexuscore.mobile.core.models.CliPermissionPreset
import ai.nexuscore.mobile.core.models.ExternalFolderMountState
import ai.nexuscore.mobile.core.models.FileEntryPlaceholder
import ai.nexuscore.mobile.core.models.LocalComponentKind
import ai.nexuscore.mobile.core.models.LocalRuntimePlaceholderInfo
import ai.nexuscore.mobile.core.models.LocalRuntimeState
import ai.nexuscore.mobile.core.models.NotificationPreferences
import ai.nexuscore.mobile.core.models.OverlayPermissionState
import ai.nexuscore.mobile.core.models.OverlayState
import ai.nexuscore.mobile.core.models.PhoneControlActionRequest
import ai.nexuscore.mobile.core.models.PhoneControlAuditRecord
import ai.nexuscore.mobile.core.models.PhoneControlSessionState
import ai.nexuscore.mobile.core.models.PhoneControlStopSource
import ai.nexuscore.mobile.core.models.RemoteFilePreview
import ai.nexuscore.mobile.core.models.RuntimeMode
import ai.nexuscore.mobile.core.models.SavedNodePeer
import ai.nexuscore.mobile.core.models.SessionSummary
import ai.nexuscore.mobile.core.models.SystemBridgeMode
import ai.nexuscore.mobile.core.models.SystemBridgeStatus
import ai.nexuscore.mobile.core.models.TaskSummary
import ai.nexuscore.mobile.core.models.UploadTransferPlaceholder
import ai.nexuscore.mobile.core.security.CredentialMigrationReport

/**
 * 面向前端的稳定状态契约。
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
        "NexusCore CLI 终端已就绪：远程模式调用节点 terminal.exec RPC（需显式 terminal:exec 权限），本地模式调用 PRoot 引擎。",
    ),
    val terminalRunning: Boolean = false,
    val terminalCwd: String = "",
    val files: List<FileEntryPlaceholder> = emptyList(),
    val filesCurrentPath: String = "",
    val filesLoading: Boolean = false,
    val filesError: String? = null,
    val filePreview: RemoteFilePreview? = null,
    val uploads: List<UploadTransferPlaceholder> = emptyList(),
    val externalWorkspaceRevoked: Boolean = false,
    val externalFolderMount: ExternalFolderMountState? = null,
    val notifications: NotificationPreferences = NotificationPreferences(),
    val localRuntime: LocalRuntimePlaceholderInfo = LocalRuntimePlaceholderInfo(),
    val localRuntimeState: LocalRuntimeState = LocalRuntimeState(),
    val credentialMigration: CredentialMigrationReport = CredentialMigrationReport(),
    val activeControlSession: PhoneControlSessionState? = null,
    val pendingExternalAction: PhoneControlActionRequest? = null,
    val overlayState: OverlayState = OverlayState(),
    val userBlocklist: Set<String> = emptySet(),
    val hardBanSamplePackages: List<String> = emptyList(),
    val controlAuditHistory: List<PhoneControlAuditRecord> = emptyList(),
    val bridgeStatus: SystemBridgeStatus = SystemBridgeStatus(),
    val bridgeProbeReport: SystemBridgeProbeReport? = null,
)

/** 所有 UI 交互回调接口（由 AppContainer 实现）。 */
interface AppActions {
    fun onSelectRuntimeMode(mode: RuntimeMode)
    fun onQrUriScanned(rawUri: String)
    fun onAddManualNode(displayName: String, address: String, port: Int, tls: Boolean)
    fun onReconnectNode(peerId: String)
    fun onRevokeLocalNodeTrust(peerId: String)
    fun onSelectExecutionNode(peerId: String)
    fun onSetCliPermission(preset: CliPermissionPreset)
    fun onRunTerminalCommandPlaceholder(command: String)
    fun onExecuteTerminalCommand(command: String) {}
    fun onCancelTerminalCommand() {}
    fun onClearTerminalOutput() {}
    fun onRefreshFiles(path: String = "") {}
    fun onPreviewFile(path: String) {}
    fun onDismissFilePreview() {}
    fun onCreateDirectory(path: String) {}
    fun onDeleteFile(path: String) {}
    fun onUploadFile(peer: SavedNodePeer, uriString: String, fileName: String, sizeBytes: Long) {}
    fun onRetryUpload(uploadId: String) {}
    fun onCancelUpload(uploadId: String) {}
    fun onMountExternalFolder(uriString: String, displayName: String, permissionValid: Boolean) {}
    fun onClearExternalFolder() {}
    fun onRefreshNodeData() {}
    fun onToggleAppDnd(enabled: Boolean)
    fun onMarkNotificationPermission(granted: Boolean)
    fun onSetLocalAutoStart(enabled: Boolean)
    fun onSetLocalManifestUrl(url: String) {}
    fun onCheckLocalRuntimeUpdates() {}
    fun onDownloadLocalComponent(kind: LocalComponentKind) {}
    fun onSkipLocalComponentUpdate(kind: LocalComponentKind) {}
    fun onCancelLocalDownload() {}
    fun onStartLocalEngine() {}
    fun onStopLocalEngine() {}
    fun onRefreshLocalProbe() {}
    fun onAddBlocklistPackage(packagePattern: String)
    fun onRemoveBlocklistPackage(packagePattern: String)
    fun onUpdateOverlayPermission(permission: OverlayPermissionState)
    fun onRefreshSystemPermissions() {}
    fun onApprovePhoneControl(authRequestHash: String, version: Int)
    fun onDenyPhoneControl(reason: String)
    fun onConfirmExternalAction(sessionId: String, actionId: String, approved: Boolean, reason: String) {}
    fun onStopPhoneControl(source: PhoneControlStopSource = PhoneControlStopSource.USER_IN_APP_STOP)
    fun onSelectBridgeMode(mode: SystemBridgeMode)
    fun onRecoverBridge()
    fun onProbeBridge() {}
    fun onDismissStatusBanner()
}
