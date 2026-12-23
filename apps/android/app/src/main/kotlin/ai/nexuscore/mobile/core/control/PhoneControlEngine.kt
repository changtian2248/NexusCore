package ai.nexuscore.mobile.core.control

import ai.nexuscore.mobile.core.models.OverlayPermissionState
import ai.nexuscore.mobile.core.models.PhoneControlActionRequest
import ai.nexuscore.mobile.core.models.PhoneControlActionStatus
import ai.nexuscore.mobile.core.models.PhoneControlAuditRecord
import ai.nexuscore.mobile.core.models.PhoneControlRejectReason
import ai.nexuscore.mobile.core.models.PhoneControlSessionState
import ai.nexuscore.mobile.core.models.PhoneControlSessionStatus
import ai.nexuscore.mobile.core.models.PhoneControlStopSource
import ai.nexuscore.mobile.core.models.SystemBridgeState
import ai.nexuscore.mobile.core.models.SystemBridgeStatus
import ai.nexuscore.mobile.core.security.FinancialHardBan
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.time.Instant

data class LocalActionCheckResult(
    val accepted: Boolean,
    val status: PhoneControlActionStatus,
    val rejectReason: PhoneControlRejectReason? = null,
    val message: String? = null,
)

/**
 * 手机端本地执行桥最终授权检查点（阶段 4）。
 *
 * 无论远端节点、Harness 预设或 Shizuku/ADB 桥如何声明，所有动作在真正执行前
 * 必须通过本类校验：
 * - 任务级授权已批准（且未被终止）
 * - 悬浮窗权限已授予且悬浮窗持续可见
 * - 未命中金融/支付类硬禁或用户禁用名单
 * - 对外发送消息/发布内容已获单独二次确认
 * - 依赖系统桥的动作仅在桥已连接且能力确实支持时放行
 */
class PhoneControlEngine(
    private val overlayController: OverlayController,
    private val clock: () -> String = { Instant.now().toString() },
) {
    private val _activeSession = MutableStateFlow<PhoneControlSessionState?>(null)
    val activeSession: StateFlow<PhoneControlSessionState?> = _activeSession.asStateFlow()

    private val _queuedActions = MutableStateFlow<List<PhoneControlActionRequest>>(emptyList())
    val queuedActions: StateFlow<List<PhoneControlActionRequest>> = _queuedActions.asStateFlow()

    private val _pendingExternalAction = MutableStateFlow<PhoneControlActionRequest?>(null)
    val pendingExternalAction: StateFlow<PhoneControlActionRequest?> = _pendingExternalAction.asStateFlow()

    private val _userBlocklist = MutableStateFlow<Set<String>>(emptySet())
    val userBlocklist: StateFlow<Set<String>> = _userBlocklist.asStateFlow()

    private val _auditHistory = MutableStateFlow<List<PhoneControlAuditRecord>>(emptyList())
    val auditHistory: StateFlow<List<PhoneControlAuditRecord>> = _auditHistory.asStateFlow()

    private var bridgeStatusProvider: () -> SystemBridgeStatus = { SystemBridgeStatus() }
    private var onRemoteStopNotify: ((sessionId: String, source: PhoneControlStopSource, reason: String) -> Unit)? = null

    init {
        overlayController.setOnStopPressedListener { sessionId, source ->
            forceStop(
                sessionId = sessionId,
                source = source,
                reason = if (source == PhoneControlStopSource.OVERLAY_PERMISSION_REVOKED) {
                    "悬浮窗权限被撤销，已立即终止操控"
                } else {
                    "用户点击悬浮窗 × 停止按钮，已立即终止操控"
                },
            )
        }
    }

    fun attachBridgeStatusProvider(provider: () -> SystemBridgeStatus) {
        bridgeStatusProvider = provider
    }

    fun setRemoteStopNotifier(notifier: (sessionId: String, source: PhoneControlStopSource, reason: String) -> Unit) {
        onRemoteStopNotify = notifier
    }

    fun addBlocklistPackage(packagePattern: String) {
        val clean = packagePattern.trim().lowercase()
        if (clean.isNotEmpty()) {
            _userBlocklist.value = _userBlocklist.value + clean
        }
    }

    fun removeBlocklistPackage(packagePattern: String) {
        _userBlocklist.value = _userBlocklist.value - packagePattern.trim().lowercase()
    }

    fun onIncomingAuthRequest(session: PhoneControlSessionState) {
        val current = _activeSession.value
        if (current != null && !current.status.isTerminal) {
            return
        }
        _activeSession.value = session.copy(status = PhoneControlSessionStatus.AWAITING_AUTH)
        _queuedActions.value = emptyList()
    }

    /**
     * 用户在 App 内批准当前任务操控。
     * 硬约束：悬浮窗权限未授予或悬浮窗无法显示时，拒绝进入 AUTHORIZED。
     */
    fun approveActiveSession(authRequestHash: String, version: Int): Result<PhoneControlSessionState> {
        val session = _activeSession.value
            ?: return Result.failure(IllegalStateException("当前没有待授权的手机操控会话"))
        if (session.status != PhoneControlSessionStatus.AWAITING_AUTH) {
            return Result.failure(IllegalStateException("操控会话当前状态为 ${session.status}，无法批准"))
        }
        if (session.authRequestHash != authRequestHash || session.version != version) {
            return Result.failure(IllegalStateException("授权请求摘要或版本不匹配，已拒绝"))
        }
        overlayController.refreshPermission()
        if (overlayController.state.value.permission != OverlayPermissionState.GRANTED) {
            return Result.failure(IllegalStateException("未获悬浮窗权限，禁止开启手机操控"))
        }
        if (!overlayController.showForSession(session.sessionId)) {
            return Result.failure(IllegalStateException("悬浮窗无法显示，禁止开启手机操控"))
        }
        val approved = session.copy(
            status = PhoneControlSessionStatus.AUTHORIZED,
            version = session.version + 1,
        )
        _activeSession.value = approved
        appendAudit(approved, reason = "用户在 App 内批准任务操控")
        return Result.success(approved)
    }

    fun denyActiveSession(reason: String = "用户在 App 内拒绝手机操控"): PhoneControlSessionState? {
        val session = _activeSession.value ?: return null
        if (session.status.isTerminal) return session
        overlayController.hide()
        val denied = session.copy(
            status = PhoneControlSessionStatus.DENIED,
            version = session.version + 1,
            failureReason = reason,
        )
        _activeSession.value = denied
        _queuedActions.value = emptyList()
        _pendingExternalAction.value = null
        appendAudit(denied, reason = reason)
        return denied
    }

    /**
     * 对外发送消息 / 发布内容的逐条二次确认。
     * 即使已批准任务级授权，也必须独立通过此确认且再次核验悬浮窗与硬禁规则。
     */
    fun confirmExternalAction(
        sessionId: String,
        actionId: String,
        approved: Boolean,
        reason: String = if (approved) "用户确认对外动作" else "用户拒绝对外动作",
    ): Result<PhoneControlActionRequest> {
        val session = _activeSession.value
            ?: return Result.failure(IllegalStateException("当前没有活跃操控会话"))
        if (session.sessionId != sessionId || session.status != PhoneControlSessionStatus.AWAITING_EXTERNAL_CONFIRM) {
            return Result.failure(IllegalStateException("会话状态不支持二次确认（${session.status}）"))
        }
        val targetAction = _queuedActions.value.firstOrNull {
            it.actionId == actionId &&
                it.sessionId == sessionId &&
                it.status == PhoneControlActionStatus.AWAITING_EXTERNAL_CONFIRM
        } ?: return Result.failure(IllegalStateException("未找到待二次确认的动作 $actionId"))

        if (!approved) {
            val rejected = targetAction.copy(status = PhoneControlActionStatus.REJECTED, externalConfirmed = false)
            _queuedActions.value = _queuedActions.value.map { if (it.actionId == actionId) rejected else it }
            _pendingExternalAction.value = null
            val nextSession = session.copy(
                status = PhoneControlSessionStatus.EXECUTING,
                version = session.version + 1,
            )
            _activeSession.value = nextSession
            appendAudit(nextSession, reason = "已拒绝对外动作 ${targetAction.kind}: $reason")
            return Result.success(rejected)
        }

        // 再次强制检查悬浮窗权限/可见性与金融硬禁
        overlayController.refreshPermission()
        val overlay = overlayController.state.value
        if (overlay.permission != OverlayPermissionState.GRANTED || !overlay.visible) {
            forceStop(
                sessionId = session.sessionId,
                source = if (overlay.permission != OverlayPermissionState.GRANTED) {
                    PhoneControlStopSource.OVERLAY_PERMISSION_REVOKED
                } else {
                    PhoneControlStopSource.SYSTEM_ERROR
                },
                reason = "二次确认时悬浮窗不可用，已立即终止操控",
            )
            return Result.failure(IllegalStateException("悬浮窗不可用，已终止操控"))
        }
        val access = FinancialHardBan.evaluate(targetAction.target, _userBlocklist.value)
        if (!access.allowed) {
            val rejected = targetAction.copy(status = PhoneControlActionStatus.REJECTED, externalConfirmed = false)
            _queuedActions.value = _queuedActions.value.map { if (it.actionId == actionId) rejected else it }
            _pendingExternalAction.value = null
            _activeSession.value = session.copy(
                status = PhoneControlSessionStatus.EXECUTING,
                version = session.version + 1,
            )
            return Result.failure(IllegalStateException(access.message ?: "目标应用被禁止"))
        }

        val confirmed = targetAction.copy(status = PhoneControlActionStatus.QUEUED, externalConfirmed = true)
        _queuedActions.value = _queuedActions.value.map { if (it.actionId == actionId) confirmed else it }
        _pendingExternalAction.value = null
        val nextSession = session.copy(
            status = PhoneControlSessionStatus.EXECUTING,
            version = session.version + 1,
        )
        _activeSession.value = nextSession
        appendAudit(nextSession, reason = "已确认对外动作 ${targetAction.kind}: $reason")
        return Result.success(confirmed)
    }

    /** 本地最终检查点：提交任何动作前必须经过此方法。 */
    fun evaluateAndEnqueue(action: PhoneControlActionRequest): LocalActionCheckResult {
        val session = _activeSession.value
            ?: return LocalActionCheckResult(
                accepted = false,
                status = PhoneControlActionStatus.REJECTED,
                rejectReason = PhoneControlRejectReason.SESSION_NOT_AUTHORIZED,
                message = "没有已批准的手机操控会话",
            )
        if (session.status.isTerminal) {
            return LocalActionCheckResult(
                accepted = false,
                status = PhoneControlActionStatus.REJECTED,
                rejectReason = PhoneControlRejectReason.SESSION_STOPPED,
                message = "手机操控已终止（${session.status}），拒绝新动作",
            )
        }
        if (session.status != PhoneControlSessionStatus.AUTHORIZED &&
            session.status != PhoneControlSessionStatus.EXECUTING
        ) {
            return LocalActionCheckResult(
                accepted = false,
                status = PhoneControlActionStatus.REJECTED,
                rejectReason = PhoneControlRejectReason.SESSION_NOT_AUTHORIZED,
                message = "当前会话尚未获批或正在等待确认",
            )
        }

        overlayController.refreshPermission()
        val overlay = overlayController.state.value
        if (overlay.permission != OverlayPermissionState.GRANTED || !overlay.visible) {
            forceStop(
                sessionId = session.sessionId,
                source = if (overlay.permission != OverlayPermissionState.GRANTED) {
                    PhoneControlStopSource.OVERLAY_PERMISSION_REVOKED
                } else {
                    PhoneControlStopSource.SYSTEM_ERROR
                },
                reason = "悬浮窗不可用，已立即终止操控",
            )
            return LocalActionCheckResult(
                accepted = false,
                status = PhoneControlActionStatus.REJECTED,
                rejectReason = if (overlay.permission != OverlayPermissionState.GRANTED) {
                    PhoneControlRejectReason.OVERLAY_PERMISSION_MISSING
                } else {
                    PhoneControlRejectReason.OVERLAY_UNAVAILABLE
                },
                message = "悬浮窗不可用，已停止操控",
            )
        }

        // 金融/支付硬禁 + 用户禁用名单
        val access = FinancialHardBan.evaluate(action.target, _userBlocklist.value)
        if (!access.allowed) {
            return LocalActionCheckResult(
                accepted = false,
                status = PhoneControlActionStatus.REJECTED,
                rejectReason = access.rejectReason,
                message = access.message,
            )
        }

        // 系统桥能力检查
        val neededCap = action.kind.requiredBridgeCapability
        if (neededCap != null) {
            val bridge = bridgeStatusProvider()
            if (bridge.state != SystemBridgeState.CONNECTED) {
                return LocalActionCheckResult(
                    accepted = false,
                    status = PhoneControlActionStatus.REJECTED,
                    rejectReason = PhoneControlRejectReason.BRIDGE_UNAVAILABLE,
                    message = "系统桥未连接，拒绝执行系统级操作",
                )
            }
            if (neededCap !in bridge.capabilities) {
                return LocalActionCheckResult(
                    accepted = false,
                    status = PhoneControlActionStatus.REJECTED,
                    rejectReason = PhoneControlRejectReason.CAPABILITY_NOT_SUPPORTED,
                    message = "当前系统桥不支持能力 $neededCap",
                )
            }
        }

        // 对外发送消息/发布内容必须单独二次确认
        if (action.kind.requiresExternalConfirm && !action.externalConfirmed) {
            val pending = action.copy(status = PhoneControlActionStatus.AWAITING_EXTERNAL_CONFIRM)
            _queuedActions.value = _queuedActions.value + pending
            _pendingExternalAction.value = pending
            _activeSession.value = session.copy(
                status = PhoneControlSessionStatus.AWAITING_EXTERNAL_CONFIRM,
                version = session.version + 1,
            )
            return LocalActionCheckResult(
                accepted = false,
                status = PhoneControlActionStatus.AWAITING_EXTERNAL_CONFIRM,
                rejectReason = PhoneControlRejectReason.EXTERNAL_CONFIRM_REQUIRED,
                message = "对外发送内容前必须单独获得用户确认",
            )
        }

        val queued = action.copy(status = PhoneControlActionStatus.QUEUED)
        _queuedActions.value = _queuedActions.value + queued
        _activeSession.value = session.copy(
            status = PhoneControlSessionStatus.EXECUTING,
            version = session.version + 1,
        )
        return LocalActionCheckResult(accepted = true, status = PhoneControlActionStatus.QUEUED)
    }

    /** 手机端优先强制停止：立即停止接单、撤销操控授权并取消全部未执行队列。 */
    fun forceStop(
        sessionId: String? = _activeSession.value?.sessionId,
        source: PhoneControlStopSource,
        reason: String,
    ): PhoneControlSessionState? {
        val current = _activeSession.value ?: return null
        if (sessionId != null && current.sessionId != sessionId) return current
        // 终止态优先级提升：不复活会话，仅允许更高优先级停止来源覆盖记录（如悬浮窗 × > remote_stop / agent_completed）。
        if (current.status.isTerminal) {
            if (stopPriority(source) > stopPriority(current.stopSource)) {
                val upgraded = current.copy(
                    status = when (source) {
                        PhoneControlStopSource.OVERLAY_PERMISSION_REVOKED,
                        PhoneControlStopSource.BRIDGE_DISCONNECTED,
                        PhoneControlStopSource.PEER_DISCONNECTED,
                        PhoneControlStopSource.SYSTEM_ERROR,
                        -> PhoneControlSessionStatus.INTERRUPTED
                        PhoneControlStopSource.AUTH_TIMEOUT -> PhoneControlSessionStatus.TIMED_OUT
                        PhoneControlStopSource.AGENT_COMPLETED -> PhoneControlSessionStatus.COMPLETED
                        else -> PhoneControlSessionStatus.STOPPED
                    },
                    version = current.version + 1,
                    stopSource = source,
                    stopReason = "$reason（覆盖原停止来源：${current.stopSource?.name?.lowercase() ?: "unknown"}）",
                    failureReason = reason,
                )
                _activeSession.value = upgraded
                appendAudit(upgraded, reason = "高优先级停止覆盖：${upgraded.stopReason}")
                onRemoteStopNotify?.invoke(upgraded.sessionId, source, reason)
                return upgraded
            }
            return current
        }

        overlayController.hide()
        val cancelled = _queuedActions.value.map { act ->
            if (act.status in setOf(
                    PhoneControlActionStatus.QUEUED,
                    PhoneControlActionStatus.AWAITING_EXTERNAL_CONFIRM,
                    PhoneControlActionStatus.DISPATCHED,
                )
            ) {
                act.copy(status = PhoneControlActionStatus.CANCELLED)
            } else {
                act
            }
        }
        val cancelledCount = cancelled.count { it.status == PhoneControlActionStatus.CANCELLED }
        _queuedActions.value = cancelled
        _pendingExternalAction.value = null

        val nextStatus = when (source) {
            PhoneControlStopSource.OVERLAY_PERMISSION_REVOKED,
            PhoneControlStopSource.BRIDGE_DISCONNECTED,
            PhoneControlStopSource.PEER_DISCONNECTED,
            PhoneControlStopSource.SYSTEM_ERROR,
            -> PhoneControlSessionStatus.INTERRUPTED

            PhoneControlStopSource.AUTH_TIMEOUT -> PhoneControlSessionStatus.TIMED_OUT
            PhoneControlStopSource.AGENT_COMPLETED -> PhoneControlSessionStatus.COMPLETED
            else -> PhoneControlSessionStatus.STOPPED
        }
        val stopped = current.copy(
            status = nextStatus,
            version = current.version + 1,
            stopSource = source,
            stopReason = reason,
            failureReason = if (nextStatus == PhoneControlSessionStatus.COMPLETED) null else reason,
            cancelledActionCount = cancelledCount,
        )
        _activeSession.value = stopped
        appendAudit(stopped, reason = reason)
        onRemoteStopNotify?.invoke(stopped.sessionId, source, reason)
        return stopped
    }

    private fun appendAudit(session: PhoneControlSessionState, reason: String?) {
        _auditHistory.value = listOf(
            PhoneControlAuditRecord(
                sessionId = session.sessionId,
                taskId = session.taskId,
                initiatingNodeId = session.initiatingNodeId,
                status = session.status,
                stopSource = session.stopSource,
                reason = reason,
                cancelledActionCount = session.cancelledActionCount,
                recordedAtIso = clock(),
            ),
        ) + _auditHistory.value
    }

    private fun stopPriority(source: PhoneControlStopSource?): Int = when (source) {
        PhoneControlStopSource.EMERGENCY_STOP -> 100
        PhoneControlStopSource.OVERLAY_STOP_BUTTON -> 95
        PhoneControlStopSource.OVERLAY_PERMISSION_REVOKED -> 90
        PhoneControlStopSource.PEER_TRUST_REVOKED -> 85
        PhoneControlStopSource.USER_IN_APP_STOP -> 80
        PhoneControlStopSource.REMOTE_STOP -> 50
        PhoneControlStopSource.PEER_DISCONNECTED -> 40
        PhoneControlStopSource.BRIDGE_DISCONNECTED -> 40
        PhoneControlStopSource.SYSTEM_ERROR -> 30
        PhoneControlStopSource.AUTH_TIMEOUT -> 20
        PhoneControlStopSource.AGENT_COMPLETED -> 10
        null -> 0
    }
}
