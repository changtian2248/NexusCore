package ai.nexuscore.mobile.core.models

/** 首次启动运行方式（方案书 §3）。选远程模式绝不下载 PRoot 系统包或核心。 */
enum class RuntimeMode {
    UNSELECTED,
    REMOTE_DESKTOP,
    REMOTE_SERVER,
    LOCAL_PROOT, // 阶段 2 PRoot 骨架（按需下载/校验/恢复；真机容器拉起未验证）
}

/** CLI 权限档位（与桌面端 Harness 预设语义对齐）。 */
enum class CliPermissionPreset(val label: String, val wireName: String) {
    READ_ONLY("只读 / Read-only", "read_only"),
    WORKSPACE("工作区内自动（默认）/ Workspace", "workspace"),
    ASK("每个动作都问 / Ask", "ask"),
    FULL_ACCESS("完全放行（不绕过手机操控授权）/ Full access", "full_access"),
}

data class SessionSummary(
    val id: String,
    val title: String,
    val nodeName: String,
    val harness: String,
    val status: String,
    val updatedAt: String,
)

data class TaskSummary(
    val id: String,
    val title: String,
    val executionNode: String,
    val status: String,
    val priority: Int,
)

data class ApprovalSummary(
    val id: String,
    val kind: String,
    val title: String,
    val sourceNode: String,
    val risk: String,
    val status: String,
)

data class FileEntryPlaceholder(
    val name: String,
    val path: String,
    val isDirectory: Boolean,
    val sizeLabel: String,
    val externalMountRevoked: Boolean = false,
    val sizeBytes: Long = 0L,
    val modifiedAt: String? = null,
)

data class RemoteFilePreview(
    val path: String,
    val sizeBytes: Long,
    val previewable: Boolean,
    val content: String? = null,
    val reason: String? = null,
)

data class ExternalFolderMountState(
    val uriString: String,
    val displayName: String,
    val permissionValid: Boolean,
    val prootBindMountSupported: Boolean = false,
    val statusNote: String = "已通过 SAF 获取目录访问授权，但真 Linux PRoot --bind 挂载在当前版本未实现/未验证（不伪装挂载成功）。 / SAF URI access recorded; real PRoot --bind mount is not implemented/verified.",
)

data class UploadTransferPlaceholder(
    val id: String,
    val fileName: String,
    val targetNode: String,
    val progressPercent: Int,
    val status: String,
    val uploadedBytes: Long = 0L,
    val totalBytes: Long = 0L,
    val errorMessage: String? = null,
    val canRetry: Boolean = false,
    val canCancel: Boolean = false,
    val targetPath: String? = null,
)

data class LocalRuntimePlaceholderInfo(
    val installedRootfsVersion: String? = null,
    val installedCoreVersion: String? = null,
    val autoStartOnLaunch: Boolean = true,
    val deferredNotice: String = "阶段 2 PRoot 骨架：仅本地模式按需下载与校验，远程模式绝不下载；真机容器拉起尚未验证。",
)

data class NotificationPreferences(
    val osPermissionGranted: Boolean = false,
    val appDndEnabled: Boolean = false,
    val dndNote: String = "免打扰仅调整通知提示呈现，不影响安全授权、悬浮窗或金融硬禁。",
)
