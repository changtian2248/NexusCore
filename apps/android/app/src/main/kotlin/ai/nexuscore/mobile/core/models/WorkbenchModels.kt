package ai.nexuscore.mobile.core.models

/** 首次启动运行方式（方案书 §3）。选远程模式绝不下载 PRoot 系统包或核心。 */
enum class RuntimeMode {
    UNSELECTED,
    REMOTE_DESKTOP,
    REMOTE_SERVER,
    LOCAL_PROOT, // 阶段 2 后置，当前仅占位
}

/** CLI 权限档位（与桌面端 Harness 预设语义对齐）。 */
enum class CliPermissionPreset(val label: String) {
    READ_ONLY("只读"),
    WORKSPACE("工作区内自动（默认）"),
    ASK("每个动作都问"),
    FULL_ACCESS("完全放行（不绕过手机操控授权）"),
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
)

data class UploadTransferPlaceholder(
    val id: String,
    val fileName: String,
    val targetNode: String,
    val progressPercent: Int,
    val status: String,
)

data class LocalRuntimePlaceholderInfo(
    val installedRootfsVersion: String? = null,
    val installedCoreVersion: String? = null,
    val autoStartOnLaunch: Boolean = true,
    val deferredNotice: String = "PRoot 本地运行按计划后置（阶段 2），远程模式全程不下载系统包。",
)

data class NotificationPreferences(
    val osPermissionGranted: Boolean = false,
    val appDndEnabled: Boolean = false,
    val dndNote: String = "免打扰仅调整通知提示呈现，不影响安全授权、悬浮窗或金融硬禁。",
)
