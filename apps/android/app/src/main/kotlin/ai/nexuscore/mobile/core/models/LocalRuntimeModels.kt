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
    @SerialName("schema_version") val schemaVersion: Int = 1,
    @SerialName("generated_at") val generatedAt: String? = null,
    val rootfs: LocalComponentArtifact? = null,
    val core: LocalComponentArtifact? = null,
)

@Serializable
data class InstalledArtifactMeta(
    val kind: String,
    val version: String,
    val arch: String,
    val sha256: String,
    @SerialName("size_bytes") val sizeBytes: Long,
    @SerialName("installed_at") val installedAt: String,
    val extracted: Boolean = false,
)

enum class LocalEngineStatus {
    NOT_INSTALLED,
    ENGINE_UNAVAILABLE,
    STOPPED,
    STARTING,
    RUNNING,
    STOPPING,
    FAILED,
}

enum class LocalDownloadPhase {
    IDLE,
    CHECKING,
    UPDATE_AVAILABLE,
    DOWNLOADING,
    VERIFYING,
    EXTRACTING,
    INSTALLED,
    FAILED_RECOVERABLE,
    CANCELLED,
}

data class LocalProotProbeReport(
    val prootBinaryPath: String? = null,
    val prootBinaryDetected: Boolean = false,
    val prootExecutable: Boolean = false,
    val prootElfValid: Boolean = false,
    val prootLoaderDetected: Boolean = false,
    val supportedAbis: List<String> = emptyList(),
    val sdkInt: Int = 0,
    val rootfsArchiveInstalled: Boolean = false,
    val rootfsExtracted: Boolean = false,
    val rootfsShellPath: String? = null,
    val coreArchiveInstalled: Boolean = false,
    val coreExtracted: Boolean = false,
    val wxExecRestrictionNoteZh: String = "",
    val wxExecRestrictionNoteEn: String = "",
    val readyToLaunch: Boolean = false,
    val blockingReasonZh: String? = null,
    val blockingReasonEn: String? = null,
)

data class LocalComponentRuntimeState(
    val kind: LocalComponentKind,
    val installedVersion: String? = null,
    val installedSha256: String? = null,
    val installedArch: String? = null,
    val installedAtIso: String? = null,
    val extracted: Boolean = false,
    val backupVersion: String? = null,
    val availableVersion: String? = null,
    val availableReleaseNotes: String? = null,
    val skippedVersion: String? = null,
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
    val manifestWarning: String? = null,
    val autoStartOnLaunch: Boolean = true,
    val engineStatus: LocalEngineStatus = LocalEngineStatus.NOT_INSTALLED,
    val engineMessage: String? = null,
    val enginePid: Long? = null,
    val engineStartedAtIso: String? = null,
    val engineLastExitCode: Int? = null,
    val engineLogs: List<String> = emptyList(),
    val checkingUpdates: Boolean = false,
    val lastCheckError: String? = null,
    val rootfs: LocalComponentRuntimeState = LocalComponentRuntimeState(LocalComponentKind.ROOTFS),
    val core: LocalComponentRuntimeState = LocalComponentRuntimeState(LocalComponentKind.CORE),
    val prootBinaryDetected: Boolean = false,
    val probeReport: LocalProotProbeReport = LocalProotProbeReport(),
    val unverifiedNotice: String =
        "下载、清单校验、Range 断点续传、SHA-256 校验、安全解包、版本备份回退与真实进程启动器已实现；当前 APK 未预置 libproot.so，真机 SELinux/W^X 下 PRoot 容器拉起尚未验证（缺失时会诚实报错，绝不 mock）。 / Download, manifest validation, resumable Range, SHA-256, safe extract, rollback and real process launcher implemented; APK ships without libproot.so and on-device PRoot launch is unverified.",
)
