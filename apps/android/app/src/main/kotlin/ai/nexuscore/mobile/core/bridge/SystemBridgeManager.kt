package ai.nexuscore.mobile.core.bridge

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import ai.nexuscore.mobile.core.models.SystemBridgeCapability
import ai.nexuscore.mobile.core.models.SystemBridgeMode
import ai.nexuscore.mobile.core.models.SystemBridgeState
import ai.nexuscore.mobile.core.models.SystemBridgeStatus
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.time.Instant

/**
 * 系统桥真实环境探测快照（只使用公开 Android API，绝不扫描未授权端口或伪造已连接）。
 */
data class SystemBridgeProbeSnapshot(
    val sdkInt: Int,
    val shizukuInstalled: Boolean = false,
    val shizukuVersion: String? = null,
    val shizukuProviderPresent: Boolean = false,
    val shizukuSdkIntegrated: Boolean = false,
    val shizukuBinderAlive: Boolean? = null,
    val shizukuPermissionGranted: Boolean? = null,
    val developerOptionsEnabled: Boolean? = null,
    val usbAdbEnabled: Boolean? = null,
    val wirelessDebuggingEnabled: Boolean? = null,
    val checkedAtIso: String = "",
    val probeErrors: List<String> = emptyList(),
)

data class SystemBridgeProbeReport(
    val mode: SystemBridgeMode,
    val snapshot: SystemBridgeProbeSnapshot,
    val status: SystemBridgeStatus,
    val summaryZh: String,
    val summaryEn: String,
)

/**
 * 系统桥环境探测器接口（生产环境使用 [AndroidSystemBridgeProbe]，单测可注入快照验证边界）。
 */
interface SystemBridgeEnvironmentProbe {
    fun captureSnapshot(): SystemBridgeProbeSnapshot
}

/**
 * 可选的真实桥接执行适配器（当 APK 集成 Shizuku SDK 或正式 ADB 传输后挂载）。
 */
interface SystemBridgeAdapter {
    val mode: SystemBridgeMode
    fun isConnected(): Boolean
    fun probeCapabilities(): Set<SystemBridgeCapability>
    fun lastError(): String? = null
}

/**
 * 基于公开 Android API 的真实系统桥环境探测器：
 * - Shizuku：检查 `moe.shizuku.privileged.api` 安装与版本、ContentProvider 存在性，
 *   并通过反射探测是否已集成 `rikka.shizuku.Shizuku` SDK 与 binder 存活/授权状态。
 * - 电脑 ADB：读取 `Settings.Global.DEVELOPMENT_SETTINGS_ENABLED` 与 `Settings.Global.ADB_ENABLED`。
 * - 无线调试：Android 11+ (API 30+) 读取 `Settings.Global.adb_wifi_enabled`；低于 API 30 如实标 UNSUPPORTED。
 *
 * 诚实原则：未实际集成 SDK 或未完成授权绑定时，绝不返回 CONNECTED，也不探测未公开本地端口。
 */
class AndroidSystemBridgeProbe(
    private val context: Context,
    private val clock: () -> String = { Instant.now().toString() },
) : SystemBridgeEnvironmentProbe {
    override fun captureSnapshot(): SystemBridgeProbeSnapshot {
        val appCtx = context.applicationContext
        val pm = appCtx.packageManager
        val cr = appCtx.contentResolver
        val errors = mutableListOf<String>()

        var shizukuInstalled = false
        var shizukuVersion: String? = null
        runCatching {
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getPackageInfo(SHIZUKU_PACKAGE, PackageManager.PackageInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(SHIZUKU_PACKAGE, 0)
            }
            shizukuInstalled = true
            shizukuVersion = info.versionName
        }.onFailure { err ->
            if (err !is PackageManager.NameNotFoundException) {
                errors += "Shizuku package query failed: ${err.message ?: err.javaClass.simpleName}"
            }
        }

        val shizukuProviderPresent = runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.resolveContentProvider(SHIZUKU_PROVIDER_AUTHORITY, PackageManager.ComponentInfoFlags.of(0)) != null
            } else {
                @Suppress("DEPRECATION")
                pm.resolveContentProvider(SHIZUKU_PROVIDER_AUTHORITY, 0) != null
            }
        }.getOrDefault(false)

        var sdkIntegrated = false
        var binderAlive: Boolean? = null
        var permGranted: Boolean? = null
        val shizukuClass = runCatching { Class.forName(SHIZUKU_CLASS_NAME) }.getOrNull()
        if (shizukuClass != null) {
            sdkIntegrated = true
            binderAlive = runCatching {
                shizukuClass.getMethod("pingBinder").invoke(null) as? Boolean
            }.getOrNull()
            if (binderAlive == true) {
                permGranted = runCatching {
                    val code = shizukuClass.getMethod("checkSelfPermission").invoke(null) as? Int
                    code == PackageManager.PERMISSION_GRANTED
                }.getOrNull()
            }
        }

        val devEnabled = runCatching {
            Settings.Global.getInt(cr, Settings.Global.DEVELOPMENT_SETTINGS_ENABLED, 0) == 1
        }.onFailure {
            errors += "无法读取开发者选项状态 / Cannot read development_settings_enabled"
        }.getOrNull()

        val adbEnabled = runCatching {
            Settings.Global.getInt(cr, Settings.Global.ADB_ENABLED, 0) == 1
        }.onFailure {
            errors += "无法读取 USB 调试状态 / Cannot read adb_enabled"
        }.getOrNull()

        val wirelessEnabled = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            runCatching {
                Settings.Global.getInt(cr, KEY_ADB_WIFI_ENABLED, 0) == 1
            }.onFailure {
                errors += "无法读取无线调试状态 / Cannot read adb_wifi_enabled"
            }.getOrNull()
        } else {
            null
        }

        return SystemBridgeProbeSnapshot(
            sdkInt = Build.VERSION.SDK_INT,
            shizukuInstalled = shizukuInstalled,
            shizukuVersion = shizukuVersion,
            shizukuProviderPresent = shizukuProviderPresent,
            shizukuSdkIntegrated = sdkIntegrated,
            shizukuBinderAlive = binderAlive,
            shizukuPermissionGranted = permGranted,
            developerOptionsEnabled = devEnabled,
            usbAdbEnabled = adbEnabled,
            wirelessDebuggingEnabled = wirelessEnabled,
            checkedAtIso = clock(),
            probeErrors = errors,
        )
    }

    companion object {
        const val SHIZUKU_PACKAGE = "moe.shizuku.privileged.api"
        const val SHIZUKU_PROVIDER_AUTHORITY = "moe.shizuku.privileged.api.shizuku"
        private const val SHIZUKU_CLASS_NAME = "rikka.shizuku.Shizuku"
        private const val KEY_ADB_WIFI_ENABLED = "adb_wifi_enabled"
    }
}

/**
 * Shizuku / 电脑 ADB / 无线调试统一系统桥管理器（阶段 5 探测真接口 + 适配挂点）。
 *
 * 诚实原则：
 * - 能探测的（Shizuku 安装/Provider/SDK、开发者选项、USB 调试、无线调试开关、API 版本）全部真探；
 * - 探不到或未接入的（未集成 Shizuku SDK、未建立授权 ADB 通道）明确标注不可用原因，绝不假装成功；
 * - 系统桥能力永不跳过手机操控的 App 内授权、禁用名单或金融硬禁。
 */
class SystemBridgeManager(
    private val probe: SystemBridgeEnvironmentProbe? = null,
    private val clock: () -> String = { Instant.now().toString() },
) {
    private var adapter: SystemBridgeAdapter? = null
    private var onStatusChanged: ((SystemBridgeStatus) -> Unit)? = null

    private val _status = MutableStateFlow(
        SystemBridgeStatus(
            mode = SystemBridgeMode.NONE,
            state = SystemBridgeState.DISCONNECTED,
            capabilities = emptySet(),
            unsupportedCapabilities = SystemBridgeCapability.entries.toSet(),
            autoRecoverAttempt = 0,
            errorReason = "尚未激活系统桥（可在下方选择并探测 Shizuku / 电脑 ADB / 无线调试） / Bridge inactive",
        ),
    )
    val status: StateFlow<SystemBridgeStatus> = _status.asStateFlow()

    private val _lastProbeReport = MutableStateFlow<SystemBridgeProbeReport?>(null)
    val lastProbeReport: StateFlow<SystemBridgeProbeReport?> = _lastProbeReport.asStateFlow()

    fun attachAdapter(nextAdapter: SystemBridgeAdapter?) {
        adapter = nextAdapter
    }

    fun setOnStatusChangedListener(listener: (SystemBridgeStatus) -> Unit) {
        onStatusChanged = listener
    }

    fun selectMode(mode: SystemBridgeMode) {
        val next = _status.value.copy(
            mode = mode,
            autoRecoverAttempt = 0,
        )
        _status.value = next
        if (probe != null) {
            probeNow(modeOverride = mode, recoverAttempt = 0)
        } else {
            val updated = next.copy(
                state = SystemBridgeState.DISCONNECTED,
                capabilities = emptySet(),
                unsupportedCapabilities = SystemBridgeCapability.entries.toSet(),
                errorReason = when (mode) {
                    SystemBridgeMode.SHIZUKU -> "等待 Shizuku 服务探测与授权 / Awaiting Shizuku probe"
                    SystemBridgeMode.ADB_PC -> "等待电脑通过 ADB 命令激活桥接 / Awaiting PC ADB activation"
                    SystemBridgeMode.ADB_WIRELESS -> "等待手机无线调试配对并激活 / Awaiting Wireless Debugging"
                    SystemBridgeMode.NONE -> "未选择系统桥接入方式 / Bridge disabled"
                },
            )
            emitStatus(updated)
        }
    }

    fun probeNow(
        modeOverride: SystemBridgeMode? = null,
        recoverAttempt: Int = _status.value.autoRecoverAttempt,
    ): SystemBridgeProbeReport? {
        val mode = modeOverride ?: _status.value.mode
        val snapshot = probe?.captureSnapshot()
            ?: SystemBridgeProbeSnapshot(sdkInt = Build.VERSION.SDK_INT, checkedAtIso = clock())

        val connectedAdapter = adapter?.takeIf { it.mode == mode && it.isConnected() }
        if (connectedAdapter != null) {
            val caps = connectedAdapter.probeCapabilities()
            val unsupported = SystemBridgeCapability.entries.toSet() - caps
            val connectedStatus = SystemBridgeStatus(
                mode = mode,
                state = SystemBridgeState.CONNECTED,
                capabilities = caps,
                unsupportedCapabilities = unsupported,
                autoRecoverAttempt = 0,
                errorReason = null,
            )
            val report = SystemBridgeProbeReport(
                mode = mode,
                snapshot = snapshot,
                status = connectedStatus,
                summaryZh = "系统桥已真实连接（${mode.name}），开放 ${caps.size} 项能力。",
                summaryEn = "Bridge connected (${mode.name}); ${caps.size} capabilities active.",
            )
            _lastProbeReport.value = report
            emitStatus(connectedStatus)
            return report
        }

        val (evaluated, summaryZh, summaryEn) = evaluateDisconnected(mode, snapshot, recoverAttempt)
        val report = SystemBridgeProbeReport(
            mode = mode,
            snapshot = snapshot,
            status = evaluated,
            summaryZh = summaryZh,
            summaryEn = summaryEn,
        )
        _lastProbeReport.value = report
        emitStatus(evaluated)
        return report
    }

    private fun evaluateDisconnected(
        mode: SystemBridgeMode,
        snap: SystemBridgeProbeSnapshot,
        attempt: Int,
    ): Triple<SystemBridgeStatus, String, String> {
        val allCaps = SystemBridgeCapability.entries.toSet()
        return when (mode) {
            SystemBridgeMode.NONE -> Triple(
                SystemBridgeStatus(
                    mode = mode,
                    state = SystemBridgeState.DISCONNECTED,
                    capabilities = emptySet(),
                    unsupportedCapabilities = allCaps,
                    autoRecoverAttempt = 0,
                    errorReason = "未启用系统桥（不影响节点连接与远程会话） / Bridge disabled",
                ),
                "当前未启用系统桥。",
                "System bridge is disabled.",
            )

            SystemBridgeMode.SHIZUKU -> when {
                !snap.shizukuInstalled -> Triple(
                    SystemBridgeStatus(
                        mode = mode,
                        state = SystemBridgeState.DISCONNECTED,
                        capabilities = emptySet(),
                        unsupportedCapabilities = allCaps,
                        autoRecoverAttempt = attempt,
                        errorReason = "未检测到 Shizuku 应用（moe.shizuku.privileged.api） / Shizuku not installed",
                    ),
                    "未检测到 Shizuku 应用；请先安装并启动服务。",
                    "Shizuku package not found on device.",
                )
                !snap.shizukuSdkIntegrated -> Triple(
                    SystemBridgeStatus(
                        mode = mode,
                        state = SystemBridgeState.UNSUPPORTED,
                        capabilities = emptySet(),
                        unsupportedCapabilities = allCaps,
                        autoRecoverAttempt = attempt,
                        errorReason = "已检测到 Shizuku (${snap.shizukuVersion ?: "未知版本"}，Provider=${snap.shizukuProviderPresent})，但当前 APK 尚未集成 Shizuku SDK 绑定（不可用，不假装已连接） / Shizuku detected; SDK binding not bundled yet",
                    ),
                    "已检测到 Shizuku ${snap.shizukuVersion ?: ""}，但当前安装包尚未集成 Shizuku SDK。",
                    "Shizuku detected, but SDK binder client is not integrated in this APK.",
                )
                snap.shizukuBinderAlive == false -> Triple(
                    SystemBridgeStatus(
                        mode = mode,
                        state = if (attempt >= MAX_AUTO_RECOVER_ATTEMPTS) SystemBridgeState.NEEDS_REACTIVATION else SystemBridgeState.DISCONNECTED,
                        capabilities = emptySet(),
                        unsupportedCapabilities = allCaps,
                        autoRecoverAttempt = attempt,
                        errorReason = "Shizuku 已安装，但服务 Binder 未运行；请在 Shizuku 内启动服务 / Shizuku service not running",
                    ),
                    "Shizuku 服务未运行，请重新启动。",
                    "Shizuku binder is not alive.",
                )
                snap.shizukuPermissionGranted == false -> Triple(
                    SystemBridgeStatus(
                        mode = mode,
                        state = SystemBridgeState.PERMISSION_DENIED,
                        capabilities = emptySet(),
                        unsupportedCapabilities = allCaps,
                        autoRecoverAttempt = attempt,
                        errorReason = "Shizuku 服务在线，但本应用未获授权 / Shizuku permission denied",
                    ),
                    "Shizuku 在线但未授权 NexusCore。",
                    "Shizuku running but permission is denied.",
                )
                else -> Triple(
                    SystemBridgeStatus(
                        mode = mode,
                        state = SystemBridgeState.DISCONNECTED,
                        capabilities = emptySet(),
                        unsupportedCapabilities = allCaps,
                        autoRecoverAttempt = attempt,
                        errorReason = "Shizuku 状态待确认（尚未绑定活跃适配器） / Shizuku adapter not bound",
                    ),
                    "Shizuku 探测完成，等待绑定执行适配器。",
                    "Shizuku probe completed; awaiting active adapter.",
                )
            }

            SystemBridgeMode.ADB_PC -> {
                val devStr = flagText(snap.developerOptionsEnabled)
                val adbStr = flagText(snap.usbAdbEnabled)
                val msg = when {
                    snap.usbAdbEnabled == true ->
                        "已检测到 USB 调试开启（开发者选项=$devStr），但当前尚未连接电脑 ADB 桥接通道（不探测未授权端口，不假装已连接） / USB debugging enabled; awaiting PC bridge activation"
                    snap.usbAdbEnabled == false ->
                        "未检测到 USB 调试开启（开发者选项=$devStr，USB 调试=$adbStr） / USB debugging disabled"
                    else ->
                        "无法读取 USB 调试状态（系统限制）；需要由可信电脑 ADB 激活 / Cannot read adb_enabled"
                }
                Triple(
                    SystemBridgeStatus(
                        mode = mode,
                        state = if (attempt >= MAX_AUTO_RECOVER_ATTEMPTS) SystemBridgeState.NEEDS_REACTIVATION else SystemBridgeState.DISCONNECTED,
                        capabilities = emptySet(),
                        unsupportedCapabilities = allCaps,
                        autoRecoverAttempt = attempt,
                        errorReason = msg,
                    ),
                    "电脑 ADB 探测：开发者选项=$devStr，USB 调试=$adbStr，通道未激活。",
                    "PC ADB probe: dev=$devStr, usb_adb=$adbStr, channel inactive.",
                )
            }

            SystemBridgeMode.ADB_WIRELESS -> when {
                snap.sdkInt < Build.VERSION_CODES.R -> Triple(
                    SystemBridgeStatus(
                        mode = mode,
                        state = SystemBridgeState.UNSUPPORTED,
                        capabilities = emptySet(),
                        unsupportedCapabilities = allCaps,
                        autoRecoverAttempt = attempt,
                        errorReason = "无线调试需要 Android 11（API 30+），当前 API ${snap.sdkInt} 不支持 / Requires Android 11+",
                    ),
                    "当前系统 API ${snap.sdkInt} 不支持无线调试。",
                    "Wireless debugging requires Android 11+ (API 30).",
                )
                else -> {
                    val devStr = flagText(snap.developerOptionsEnabled)
                    val wifiStr = flagText(snap.wirelessDebuggingEnabled)
                    val msg = when (snap.wirelessDebuggingEnabled) {
                        true -> "已检测到无线调试开启（开发者选项=$devStr），等待配对激活桥接通道（不扫描未公开端口，不假装已连接） / Wireless debugging on; awaiting paired bridge"
                        false -> "未检测到无线调试开启（开发者选项=$devStr） / Wireless debugging disabled"
                        null -> "无法读取无线调试状态（系统限制） / Cannot read adb_wifi_enabled"
                    }
                    Triple(
                        SystemBridgeStatus(
                            mode = mode,
                            state = if (attempt >= MAX_AUTO_RECOVER_ATTEMPTS) SystemBridgeState.NEEDS_REACTIVATION else SystemBridgeState.DISCONNECTED,
                            capabilities = emptySet(),
                            unsupportedCapabilities = allCaps,
                            autoRecoverAttempt = attempt,
                            errorReason = msg,
                        ),
                        "无线调试探测：开发者选项=$devStr，无线调试=$wifiStr，通道未激活。",
                        "Wireless ADB probe: dev=$devStr, wireless_adb=$wifiStr, channel inactive.",
                    )
                }
            }
        }
    }

    fun requestAutoRecover() {
        val current = _status.value
        if (current.mode == SystemBridgeMode.NONE) return
        val nextAttempt = current.autoRecoverAttempt + 1
        if (probe != null || adapter != null) {
            val report = probeNow(modeOverride = current.mode, recoverAttempt = nextAttempt)
            if (report != null && report.status.state == SystemBridgeState.CONNECTED) {
                return
            }
        }
        val nextState = if (nextAttempt >= MAX_AUTO_RECOVER_ATTEMPTS) {
            SystemBridgeState.NEEDS_REACTIVATION
        } else {
            SystemBridgeState.RECOVERING
        }
        val baseReason = _status.value.errorReason
        emitStatus(
            _status.value.copy(
                state = nextState,
                autoRecoverAttempt = nextAttempt,
                errorReason = if (nextState == SystemBridgeState.NEEDS_REACTIVATION) {
                    "自动恢复已失败 $nextAttempt 次，请按指引重新激活 ${current.mode.name}（${baseReason ?: ""}） / Needs reactivation"
                } else {
                    "正在重新探测并恢复连接（第 $nextAttempt 次尝试） / Recovering ($nextAttempt/$MAX_AUTO_RECOVER_ATTEMPTS)"
                },
            ),
        )
    }

    fun updateFromAdapter(next: SystemBridgeStatus) {
        emitStatus(next)
    }

    private fun emitStatus(next: SystemBridgeStatus) {
        _status.value = next
        onStatusChanged?.invoke(next)
    }

    private fun flagText(flag: Boolean?): String = when (flag) {
        true -> "开/On"
        false -> "关/Off"
        null -> "未知/Unknown"
    }

    companion object {
        const val MAX_AUTO_RECOVER_ATTEMPTS = 3

        fun create(context: Context): SystemBridgeManager =
            SystemBridgeManager(probe = AndroidSystemBridgeProbe(context))
    }
}
