package ai.nexuscore.mobile.core.models

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** 三层权限模型（方案书 §5.4）。前两者绝不能跳过手机操控任务级授权。 */
@Serializable
enum class AuthorizationLayer {
    @SerialName("harness_workspace") HARNESS_WORKSPACE,
    @SerialName("system_bridge") SYSTEM_BRIDGE,
    @SerialName("phone_control_task") PHONE_CONTROL_TASK,
}

@Serializable
enum class PhoneControlSessionStatus {
    @SerialName("requested") REQUESTED,
    @SerialName("awaiting_auth") AWAITING_AUTH,
    @SerialName("authorized") AUTHORIZED,
    @SerialName("executing") EXECUTING,
    @SerialName("awaiting_external_confirm") AWAITING_EXTERNAL_CONFIRM,
    @SerialName("completed") COMPLETED,
    @SerialName("denied") DENIED,
    @SerialName("timed_out") TIMED_OUT,
    @SerialName("stopped") STOPPED,
    @SerialName("interrupted") INTERRUPTED,
    ;

    val isTerminal: Boolean
        get() = this in setOf(COMPLETED, DENIED, TIMED_OUT, STOPPED, INTERRUPTED)
}

@Serializable
enum class PhoneControlStopSource {
    @SerialName("agent_completed") AGENT_COMPLETED,
    @SerialName("overlay_stop_button") OVERLAY_STOP_BUTTON,
    @SerialName("overlay_permission_revoked") OVERLAY_PERMISSION_REVOKED,
    @SerialName("user_in_app_stop") USER_IN_APP_STOP,
    @SerialName("remote_stop") REMOTE_STOP,
    @SerialName("bridge_disconnected") BRIDGE_DISCONNECTED,
    @SerialName("peer_disconnected") PEER_DISCONNECTED,
    @SerialName("peer_trust_revoked") PEER_TRUST_REVOKED,
    @SerialName("auth_timeout") AUTH_TIMEOUT,
    @SerialName("emergency_stop") EMERGENCY_STOP,
    @SerialName("system_error") SYSTEM_ERROR,
}

@Serializable
enum class PhoneControlActionKind {
    @SerialName("tap") TAP,
    @SerialName("long_press") LONG_PRESS,
    @SerialName("swipe") SWIPE,
    @SerialName("input_text") INPUT_TEXT,
    @SerialName("key_event") KEY_EVENT,
    @SerialName("launch_app") LAUNCH_APP,
    @SerialName("open_url") OPEN_URL,
    @SerialName("screenshot") SCREENSHOT,
    @SerialName("read_ui_tree") READ_UI_TREE,
    @SerialName("send_message") SEND_MESSAGE,
    @SerialName("post_content") POST_CONTENT,
    @SerialName("system_shell") SYSTEM_SHELL,
    @SerialName("app_freeze") APP_FREEZE,
    @SerialName("app_unfreeze") APP_UNFREEZE,
    @SerialName("wait") WAIT,
    ;

    val requiresExternalConfirm: Boolean
        get() = this == SEND_MESSAGE || this == POST_CONTENT

    val requiredBridgeCapability: SystemBridgeCapability?
        get() = when (this) {
            SYSTEM_SHELL -> SystemBridgeCapability.SHELL_EXEC
            APP_FREEZE -> SystemBridgeCapability.FREEZE_APP
            APP_UNFREEZE -> SystemBridgeCapability.UNFREEZE_APP
            else -> null
        }
}

@Serializable
enum class PhoneControlActionStatus {
    @SerialName("queued") QUEUED,
    @SerialName("awaiting_external_confirm") AWAITING_EXTERNAL_CONFIRM,
    @SerialName("dispatched") DISPATCHED,
    @SerialName("succeeded") SUCCEEDED,
    @SerialName("failed") FAILED,
    @SerialName("rejected") REJECTED,
    @SerialName("cancelled") CANCELLED,
}

@Serializable
enum class PhoneControlRejectReason {
    @SerialName("session_not_authorized") SESSION_NOT_AUTHORIZED,
    @SerialName("session_stopped") SESSION_STOPPED,
    @SerialName("session_expired") SESSION_EXPIRED,
    @SerialName("overlay_unavailable") OVERLAY_UNAVAILABLE,
    @SerialName("overlay_permission_missing") OVERLAY_PERMISSION_MISSING,
    @SerialName("blocklisted_app") BLOCKLISTED_APP,
    @SerialName("financial_payment_hard_banned") FINANCIAL_PAYMENT_HARD_BANNED,
    @SerialName("external_confirm_required") EXTERNAL_CONFIRM_REQUIRED,
    @SerialName("external_confirm_denied") EXTERNAL_CONFIRM_DENIED,
    @SerialName("bridge_unavailable") BRIDGE_UNAVAILABLE,
    @SerialName("capability_not_supported") CAPABILITY_NOT_SUPPORTED,
    @SerialName("peer_untrusted") PEER_UNTRUSTED,
    @SerialName("sequence_conflict") SEQUENCE_CONFLICT,
    @SerialName("emergency_stop_active") EMERGENCY_STOP_ACTIVE,
}

@Serializable
enum class OverlayPermissionState {
    @SerialName("granted") GRANTED,
    @SerialName("denied") DENIED,
    @SerialName("unknown") UNKNOWN,
}

@Serializable
data class OverlayState(
    val permission: OverlayPermissionState = OverlayPermissionState.UNKNOWN,
    val visible: Boolean = false,
    val draggable: Boolean = true,
    @SerialName("showing_stop_button") val showingStopButton: Boolean = false,
    @SerialName("active_session_id") val activeSessionId: String? = null,
    val reason: String? = null,
)

@Serializable
enum class SystemBridgeMode {
    @SerialName("shizuku") SHIZUKU,
    @SerialName("adb_pc") ADB_PC,
    @SerialName("adb_wireless") ADB_WIRELESS,
    @SerialName("none") NONE,
}

@Serializable
enum class SystemBridgeState {
    @SerialName("connected") CONNECTED,
    @SerialName("disconnected") DISCONNECTED,
    @SerialName("recovering") RECOVERING,
    @SerialName("needs_reactivation") NEEDS_REACTIVATION,
    @SerialName("unsupported") UNSUPPORTED,
    @SerialName("permission_denied") PERMISSION_DENIED,
}

@Serializable
enum class SystemBridgeCapability {
    @SerialName("shell_exec") SHELL_EXEC,
    @SerialName("list_processes") LIST_PROCESSES,
    @SerialName("freeze_app") FREEZE_APP,
    @SerialName("unfreeze_app") UNFREEZE_APP,
    @SerialName("input_inject") INPUT_INJECT,
    @SerialName("ui_accessibility") UI_ACCESSIBILITY,
    @SerialName("screenshot") SCREENSHOT,
}

@Serializable
data class SystemBridgeStatus(
    val mode: SystemBridgeMode = SystemBridgeMode.NONE,
    val state: SystemBridgeState = SystemBridgeState.DISCONNECTED,
    val capabilities: Set<SystemBridgeCapability> = emptySet(),
    @SerialName("unsupported_capabilities") val unsupportedCapabilities: Set<SystemBridgeCapability> = emptySet(),
    @SerialName("auto_recover_attempt") val autoRecoverAttempt: Int = 0,
    @SerialName("error_reason") val errorReason: String? = null,
)

data class PhoneAppTarget(
    val packageName: String?,
    val appLabel: String? = null,
    val componentName: String? = null,
    val category: String? = null,
)

data class PhoneControlSessionState(
    val sessionId: String,
    val taskId: String,
    val initiatingNodeId: String,
    val peerId: String,
    val purpose: String,
    val status: PhoneControlSessionStatus,
    val version: Int,
    val authRequestHash: String,
    val harnessPermissionPreset: String? = null,
    val stopSource: PhoneControlStopSource? = null,
    val stopReason: String? = null,
    val failureReason: String? = null,
    val cancelledActionCount: Int = 0,
)

data class PhoneControlActionRequest(
    val actionId: String,
    val sessionId: String,
    val seq: Int,
    val kind: PhoneControlActionKind,
    val target: PhoneAppTarget,
    val summary: String,
    val status: PhoneControlActionStatus = PhoneControlActionStatus.QUEUED,
    val externalConfirmed: Boolean = false,
)

data class PhoneControlAuditRecord(
    val sessionId: String,
    val taskId: String,
    val initiatingNodeId: String,
    val status: PhoneControlSessionStatus,
    val stopSource: PhoneControlStopSource? = null,
    val reason: String? = null,
    val cancelledActionCount: Int = 0,
    val recordedAtIso: String,
)
