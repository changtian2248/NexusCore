package ai.nexuscore.mobile.core.models

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

enum class LocalComponentKind(val id: String, val labelZh: String, val labelEn: String) {
    ROOTFS("rootfs", "Linux 系统包 (rootfs)", "Linux Rootfs"),
    CORE("core", "NexusCore 核心", "NexusCore Core"),
}

@Serializable
data class LocalComponentArtifact(
    val version: String,
    val arch: String = "arm64-v8a",
    val url: String,
    val sha256: String,
    @SerialName("size_bytes") val sizeBytes: Long = 0L,
    @SerialName("release_notes") val releaseNotes: String? = null,
)

@Serializable
data class LocalRuntimeManifest(
    val rootfs: LocalComponentArtifact? = null,
    val core: LocalComponentArtifact? = null,
)

enum class LocalEngineStatus {
    NOT_INSTALLED,
    ENGINE_UNAVAILABLE,
    STOPPED,
    STARTING,
    RUNNING,
    FAILED,
}

enum class LocalDownloadPhase {
    IDLE,
    CHECKING,
    UPDATE_AVAILABLE,
    DOWNLOADING,
    VERIFYING,
    INSTALLED,
    FAILED_RECOVERABLE,
    CANCELLED,
}

data class LocalComponentRuntimeState(
    val kind: LocalComponentKind,
    val installedVersion: String? = null,
    val availableVersion: String? = null,
    val updateAvailable: Boolean = false,
    val downloadPhase: LocalDownloadPhase = LocalDownloadPhase.IDLE,
    val downloadedBytes: Long = 0L,
    val totalBytes: Long = 0L,
    val hasPartialResumeFile: Boolean = false,
    val lastError: String? = null,
    val previousVersionStillRunnable: Boolean = false,
) {
    val progressPercent: Int
        get() = when {
            downloadPhase == LocalDownloadPhase.INSTALLED -> 100
            totalBytes > 0L -> ((downloadedBytes * 100L) / totalBytes).toInt().coerceIn(0, 100)
            else -> 0
        }
}

data class LocalRuntimeState(
    val manifestUrl: String = "",
    val autoStartOnLaunch: Boolean = true,
    val engineStatus: LocalEngineStatus = LocalEngineStatus.NOT_INSTALLED,
    val engineMessage: String? = null,
    val checkingUpdates: Boolean = false,
    val lastCheckError: String? = null,
    val rootfs: LocalComponentRuntimeState = LocalComponentRuntimeState(LocalComponentKind.ROOTFS),
    val core: LocalComponentRuntimeState = LocalComponentRuntimeState(LocalComponentKind.CORE),
    val prootBinaryDetected: Boolean = false,
    val unverifiedNotice: String = "阶段 2 骨架：下载/断点续传/SHA-256 校验/版本回退保护已就绪；真机 PRoot 容器拉起与 SELinux 兼容尚未验证，若缺失 proot 二进制或系统包会诚实报错。",
)
