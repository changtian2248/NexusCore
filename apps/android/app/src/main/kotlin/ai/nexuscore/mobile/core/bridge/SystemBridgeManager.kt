package ai.nexuscore.mobile.core.bridge

import ai.nexuscore.mobile.core.models.SystemBridgeCapability
import ai.nexuscore.mobile.core.models.SystemBridgeMode
import ai.nexuscore.mobile.core.models.SystemBridgeState
import ai.nexuscore.mobile.core.models.SystemBridgeStatus
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Shizuku / 电脑 ADB / 无线调试统一系统桥接口（阶段 5 接入真实桥实现）。
 *
 * 诚实原则：未真实接入或设备不支持的能力一律明确标注，绝不假装成功。
 * 系统桥能力永不跳过手机操控的 App 内授权、禁用名单或金融硬禁。
 */
class SystemBridgeManager {
    private val _status = MutableStateFlow(
        SystemBridgeStatus(
            mode = SystemBridgeMode.NONE,
            state = SystemBridgeState.DISCONNECTED,
            capabilities = emptySet(),
            unsupportedCapabilities = SystemBridgeCapability.entries.toSet(),
            autoRecoverAttempt = 0,
            errorReason = "尚未激活系统桥（阶段 5 联调开放 Shizuku / 电脑 ADB / 无线调试）",
        ),
    )
    val status: StateFlow<SystemBridgeStatus> = _status.asStateFlow()

    fun selectMode(mode: SystemBridgeMode) {
        _status.value = _status.value.copy(
            mode = mode,
            state = SystemBridgeState.DISCONNECTED,
            autoRecoverAttempt = 0,
            errorReason = when (mode) {
                SystemBridgeMode.SHIZUKU -> "等待 Shizuku 服务连接与授权"
                SystemBridgeMode.ADB_PC -> "等待电脑通过 ADB 命令激活桥接"
                SystemBridgeMode.ADB_WIRELESS -> "等待手机无线调试配对并激活"
                SystemBridgeMode.NONE -> "未选择系统桥接入方式"
            },
        )
    }

    fun requestAutoRecover() {
        val current = _status.value
        if (current.mode == SystemBridgeMode.NONE) return
        val nextAttempt = current.autoRecoverAttempt + 1
        _status.value = if (nextAttempt >= 3) {
            current.copy(
                state = SystemBridgeState.NEEDS_REACTIVATION,
                autoRecoverAttempt = nextAttempt,
                errorReason = "自动恢复多次失败，请按指引重新激活 ${current.mode.name}",
            )
        } else {
            current.copy(
                state = SystemBridgeState.RECOVERING,
                autoRecoverAttempt = nextAttempt,
                errorReason = "正在自动恢复连接（第 $nextAttempt 次尝试）",
            )
        }
    }

    fun updateFromAdapter(next: SystemBridgeStatus) {
        _status.value = next
    }
}
