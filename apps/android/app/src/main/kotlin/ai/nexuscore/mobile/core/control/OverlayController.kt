package ai.nexuscore.mobile.core.control

import ai.nexuscore.mobile.core.models.OverlayPermissionState
import ai.nexuscore.mobile.core.models.OverlayState
import ai.nexuscore.mobile.core.models.PhoneControlStopSource
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * 悬浮窗停止语义协议层接口（阶段 4）。
 *
 * 真实 WindowManager 悬浮窗 View（尺寸适中、可拖动、常驻可见、显眼“×”停止按钮）
 * 将在真机联调阶段挂载此接口；UI 与协议层严格解耦。
 */
interface OverlayController {
    val state: StateFlow<OverlayState>
    fun updatePermission(permission: OverlayPermissionState)
    fun refreshPermission() {}
    fun showForSession(sessionId: String): Boolean
    fun hide()
    fun updatePosition(x: Int, y: Int)
    fun setOnStopPressedListener(listener: (sessionId: String, source: PhoneControlStopSource) -> Unit)
    fun simulateStopButtonTap()
}

class ProtocolOverlayController : OverlayController {
    private val _state = MutableStateFlow(OverlayState())
    override val state: StateFlow<OverlayState> = _state.asStateFlow()

    private var onStopPressed: ((String, PhoneControlStopSource) -> Unit)? = null

    override fun updatePermission(permission: OverlayPermissionState) {
        val prev = _state.value
        val nextVisible = permission == OverlayPermissionState.GRANTED && prev.visible
        _state.value = prev.copy(
            permission = permission,
            visible = nextVisible,
            showingStopButton = nextVisible,
            reason = if (permission == OverlayPermissionState.GRANTED) null else "悬浮窗权限未授予或已被撤销",
        )
        if (permission != OverlayPermissionState.GRANTED && prev.activeSessionId != null) {
            onStopPressed?.invoke(prev.activeSessionId, PhoneControlStopSource.OVERLAY_PERMISSION_REVOKED)
        }
    }

    override fun showForSession(sessionId: String): Boolean {
        val current = _state.value
        if (current.permission != OverlayPermissionState.GRANTED) {
            _state.value = current.copy(
                visible = false,
                showingStopButton = false,
                activeSessionId = null,
                reason = "未获得悬浮窗权限，拒绝显示并禁止开启手机操控",
            )
            return false
        }
        _state.value = current.copy(
            visible = true,
            draggable = true,
            showingStopButton = true,
            activeSessionId = sessionId,
            reason = null,
        )
        return true
    }

    override fun hide() {
        _state.value = _state.value.copy(
            visible = false,
            showingStopButton = false,
            activeSessionId = null,
        )
    }

    override fun updatePosition(x: Int, y: Int) {
        // 真实拖动坐标在 WindowManager 实现中持久化，协议层仅保留占位钩子。
    }

    override fun setOnStopPressedListener(listener: (sessionId: String, source: PhoneControlStopSource) -> Unit) {
        onStopPressed = listener
    }

    override fun simulateStopButtonTap() {
        val sessionId = _state.value.activeSessionId ?: return
        hide()
        onStopPressed?.invoke(sessionId, PhoneControlStopSource.OVERLAY_STOP_BUTTON)
    }
}
