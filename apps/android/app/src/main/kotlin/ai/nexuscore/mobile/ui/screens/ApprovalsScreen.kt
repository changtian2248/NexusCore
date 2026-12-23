package ai.nexuscore.mobile.ui.screens

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import ai.nexuscore.mobile.core.models.ApprovalSummary
import ai.nexuscore.mobile.core.models.NodeConnectionState
import ai.nexuscore.mobile.core.models.NodePairStatus
import ai.nexuscore.mobile.core.models.OverlayPermissionState
import ai.nexuscore.mobile.core.models.OverlayState
import ai.nexuscore.mobile.core.models.PhoneControlActionKind
import ai.nexuscore.mobile.core.models.PhoneControlActionRequest
import ai.nexuscore.mobile.core.models.PhoneControlActionStatus
import ai.nexuscore.mobile.core.models.PhoneControlAuditRecord
import ai.nexuscore.mobile.core.models.PhoneControlSessionState
import ai.nexuscore.mobile.core.models.PhoneControlSessionStatus
import ai.nexuscore.mobile.core.models.PhoneControlStopSource
import ai.nexuscore.mobile.core.models.SystemBridgeMode
import ai.nexuscore.mobile.core.models.SystemBridgeState
import ai.nexuscore.mobile.core.models.SystemBridgeStatus
import ai.nexuscore.mobile.core.security.FinancialHardBan
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * 审批页。
 *
 * 所有授权结果以 AppUiState 为准，不在界面内模拟批准、拒绝或停止成功。
 * 未接入的操作保持禁用，不通过其他授权层级替代手机操控授权。
 */
@Composable
fun ApprovalsScreen(
    state: AppUiState,
    actions: AppActions,
    modifier: Modifier = Modifier,

    // TODO: 补齐 AppUiState 契约后，直接读取普通审批列表及待二次确认动作。
    approvals: List<ApprovalSummary>? = null,
    pendingExternalAction: PhoneControlActionRequest? = state.pendingExternalAction,

    // TODO: 对接 AppActions 中实际的任务批准、拒绝接口。
    // 批准时必须由核心校验 sessionId、authRequestHash 和 version。
    onTaskDecision: (
        AppActions.(
            session: PhoneControlSessionState,
            approved: Boolean,
        ) -> Result<Unit>
    )? = null,

    // 对接 AppActions 对外动作二次确认接口。
    // 核心必须校验 sessionId、actionId、待确认动作状态以及悬浮窗与金融硬禁规则。
    onExternalDecision: (
        AppActions.(
            session: PhoneControlSessionState,
            action: PhoneControlActionRequest,
            approved: Boolean,
        ) -> Result<Unit>
    )? = { session, action, approved ->
        onConfirmExternalAction(
            sessionId = session.sessionId,
            actionId = action.actionId,
            approved = approved,
            reason = if (approved) "用户在审批页确认对外动作" else "用户在审批页拒绝对外动作",
        )
        Result.success(Unit)
    },

    // TODO: 对接 AppActions 中实际的手机操控强制停止接口。
    onStopControl: (
        AppActions.(
            session: PhoneControlSessionState,
            source: PhoneControlStopSource,
        ) -> Result<Unit>
    )? = null,
) {
    val context = LocalContext.current
    val session = state.activeControlSession
    val overlay = state.overlayState
    val bridge = state.bridgeStatus

    val awaitingAuthorization =
        session?.status == PhoneControlSessionStatus.AWAITING_AUTH

    val awaitingExternalConfirmation =
        session?.status == PhoneControlSessionStatus.AWAITING_EXTERNAL_CONFIRM

    val externalAction = pendingExternalAction?.takeIf { action ->
        awaitingExternalConfirmation &&
            action.sessionId == session?.sessionId &&
            action.kind.requiresExternalConfirm &&
            action.status == PhoneControlActionStatus.AWAITING_EXTERNAL_CONFIRM &&
            !action.externalConfirmed
    }

    val initiatingPeer = state.peers.firstOrNull { peer ->
        peer.nodeId == session?.initiatingNodeId
    }

    val history = remember(state.controlAuditHistory) {
        state.controlAuditHistory.sortedByDescending { record ->
            runCatching { Instant.parse(record.recordedAtIso) }.getOrNull()
        }
    }

    var showHistory by rememberSaveable { mutableStateOf(false) }
    var showPolicy by rememberSaveable { mutableStateOf(false) }

    var systemOverlayGranted by remember {
        mutableStateOf(hasSystemOverlayPermission(context))
    }

    var settingsError by remember { mutableStateOf<String?>(null) }

    val overlaySettingsLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.StartActivityForResult(),
    ) {
        val granted = hasSystemOverlayPermission(context)
        systemOverlayGranted = granted
        // 仅同步系统悬浮窗权限状态，不伪造 visible / showingStopButton / activeSessionId。
        actions.onUpdateOverlayPermission(
            if (granted) OverlayPermissionState.GRANTED else OverlayPermissionState.DENIED,
        )
    }

    val openOverlaySettings: () -> Unit = {
        settingsError = null

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.fromParts("package", context.packageName, null),
            )

            runCatching {
                overlaySettingsLauncher.launch(intent)
            }.onFailure {
                val fallback = Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.fromParts("package", context.packageName, null),
                )

                runCatching {
                    overlaySettingsLauncher.launch(fallback)
                }.onFailure {
                    settingsError = "无法打开系统设置，请手动检查悬浮窗权限。"
                }
            }
        }
    }

    LaunchedEffect(session?.sessionId, session?.status, overlay.permission) {
        systemOverlayGranted = hasSystemOverlayPermission(context)
    }

    LaunchedEffect(systemOverlayGranted, overlay.permission) {
        val desired = if (systemOverlayGranted) {
            OverlayPermissionState.GRANTED
        } else {
            OverlayPermissionState.DENIED
        }
        if (overlay.permission != desired) {
            actions.onUpdateOverlayPermission(desired)
        }
    }

    val effectiveApprovals = approvals ?: state.approvals

    val authorizationProblems = buildList {
        if (session != null) {
            if (
                session.sessionId.isBlank() ||
                session.taskId.isBlank() ||
                session.initiatingNodeId.isBlank() ||
                session.purpose.isBlank()
            ) {
                add("授权请求信息不完整，无法批准。")
            }

            if (awaitingAuthorization && session.authRequestHash.isBlank()) {
                add("缺少授权请求摘要，无法核验本次请求。")
            }

            when {
                initiatingPeer == null -> {
                    add("未找到发起节点的配对记录，请先核实节点身份。")
                }

                initiatingPeer.trustStatus != NodePairStatus.APPROVED -> {
                    add("发起节点尚未获得信任或信任已失效。")
                }

                initiatingPeer.connectionState != NodeConnectionState.CONNECTED -> {
                    add("发起节点当前未连接。")
                }
            }

            addAll(
                overlayApprovalProblems(
                    session = session,
                    overlay = overlay,
                    systemPermissionGranted = systemOverlayGranted,
                ),
            )
        }
    }

    val externalAccess = externalAction?.let { action ->
        FinancialHardBan.evaluate(
            target = action.target,
            userBlocklist = state.userBlocklist,
        )
    }

    val externalProblems = buildList {
        addAll(authorizationProblems)

        if (externalAction == null) {
            add("尚未收到完整的待确认动作，不能批准对外发送。")
        } else {
            if (externalAction.actionId.isBlank()) {
                add("待确认动作缺少有效标识。")
            }

            if (externalAction.summary.isBlank()) {
                add("缺少本次发送或发布的内容摘要。")
            }

            if (externalAction.target.packageName.isNullOrBlank()) {
                add("无法核实目标应用。")
            }

            if (externalAccess?.allowed != true) {
                add(externalAccess?.message ?: "目标应用不允许执行此操作。")
            }
        }
    }

    key(
        session?.sessionId,
        session?.version,
        session?.authRequestHash,
        session?.status,
        externalAction,
    ) {
        var showDecisionDialog by remember {
            mutableStateOf(awaitingAuthorization || awaitingExternalConfirmation)
        }

        var submitting by remember { mutableStateOf(false) }
        var stopping by remember { mutableStateOf(false) }
        var operationError by remember { mutableStateOf<String?>(null) }

        val stopControl: () -> Unit = stop@{
            val current = session ?: return@stop

            if (current.status.isTerminal || stopping) {
                return@stop
            }

            stopping = true
            operationError = null

            val callback = onStopControl
            if (callback != null) {
                val result = runCatching {
                    callback.invoke(
                        actions,
                        current,
                        PhoneControlStopSource.USER_IN_APP_STOP,
                    )
                }.getOrElse { Result.failure(it) }

                result.onFailure {
                    stopping = false
                    operationError = "停止请求未能完成，请重试或点击悬浮窗上的 ×。"
                }
            } else {
                actions.onStopPhoneControl(PhoneControlStopSource.USER_IN_APP_STOP)
                stopping = false
            }
        }

        val decideTask: (Boolean) -> Unit = decide@{ approved ->
            val current = session ?: return@decide

            if (
                submitting ||
                stopping ||
                current.status != PhoneControlSessionStatus.AWAITING_AUTH
            ) {
                return@decide
            }

            if (approved) {
                systemOverlayGranted = hasSystemOverlayPermission(context)

                if (
                    authorizationProblems.isNotEmpty() ||
                    !systemOverlayGranted ||
                    overlay.permission != OverlayPermissionState.GRANTED
                ) {
                    operationError = "安全条件未满足，本次授权未提交。"
                    return@decide
                }
            }

            submitting = true
            operationError = null

            val callback = onTaskDecision
            if (callback != null) {
                val result = runCatching {
                    callback.invoke(actions, current, approved)
                }.getOrElse { Result.failure(it) }

                result.onFailure {
                    submitting = false
                    operationError = if (approved) {
                        "授权未通过，请检查请求是否过期及悬浮窗状态。"
                    } else {
                        "拒绝请求未能提交，请重试。"
                    }
                }
            } else {
                if (approved) {
                    actions.onApprovePhoneControl(current.authRequestHash, current.version)
                } else {
                    actions.onDenyPhoneControl("用户在审批页拒绝")
                }
                submitting = false
            }
        }

        val decideExternal: (Boolean) -> Unit = decide@{ approved ->
            val current = session ?: return@decide
            val action = externalAction ?: return@decide
            val callback = onExternalDecision ?: return@decide

            if (
                submitting ||
                stopping ||
                current.status != PhoneControlSessionStatus.AWAITING_EXTERNAL_CONFIRM ||
                action.sessionId != current.sessionId ||
                action.status != PhoneControlActionStatus.AWAITING_EXTERNAL_CONFIRM ||
                action.externalConfirmed ||
                !action.kind.requiresExternalConfirm
            ) {
                return@decide
            }

            if (approved) {
                systemOverlayGranted = hasSystemOverlayPermission(context)

                val access = FinancialHardBan.evaluate(
                    target = action.target,
                    userBlocklist = state.userBlocklist,
                )

                if (
                    externalProblems.isNotEmpty() ||
                    !systemOverlayGranted ||
                    !overlay.isAvailableFor(current.sessionId) ||
                    !access.allowed
                ) {
                    operationError = "安全检查未通过，本次对外动作未获确认。"
                    return@decide
                }
            }

            submitting = true
            operationError = null

            val result = runCatching {
                callback.invoke(actions, current, action, approved)
            }.getOrElse { Result.failure(it) }

            result.onFailure {
                submitting = false
                operationError = "二次确认未能提交，请核实动作是否仍然有效。"
            }.onSuccess {
                // onConfirmExternalAction 为同步 Unit 回调，若核心拒绝会写入 statusBanner；
                // 此处及时复位 submitting 避免按钮永久锁定。
                submitting = false
            }
        }

        LazyColumn(
            modifier = modifier.fillMaxWidth(),
            contentPadding = PaddingValues(
                start = 16.dp,
                end = 16.dp,
                top = 16.dp,
                bottom = 32.dp,
            ),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item(key = "approval_header") {
                Column(
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = "审批",
                        style = MaterialTheme.typography.headlineSmall,
                        fontWeight = FontWeight.Bold,
                    )

                    Text(
                        text = "核实请求来源和操作用途，再决定是否授权。",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }

            item(key = "approval_summary") {
                ApprovalCard {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        ApprovalCounter(
                            title = "手机操控待授权",
                            value = if (awaitingAuthorization) "1" else "0",
                            modifier = Modifier.weight(1f),
                        )

                        ApprovalCounter(
                            title = "对外动作待确认",
                            value = if (awaitingExternalConfirmation) "1" else "0",
                            modifier = Modifier.weight(1f),
                        )

                        ApprovalCounter(
                            title = "审计记录",
                            value = history.size.toString(),
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            item(key = "control_title") {
                ApprovalSectionTitle("手机操控")
            }

            if (session == null || session.status.isTerminal) {
                item(key = "no_active_control") {
                    ApprovalCard {
                        Text(
                            text = "暂无待处理的手机操控请求",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.Medium,
                        )

                        Text(
                            text = "节点配对和系统桥连接不会自动获得手机操控权限。",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )

                        if (session != null) {
                            ApprovalField(
                                label = "最近状态",
                                value = session.status.approvalLabel(),
                            )

                            val reason = session.stopReason ?: session.failureReason

                            if (!reason.isNullOrBlank()) {
                                ApprovalField(
                                    label = "处理说明",
                                    value = reason,
                                )
                            }
                        }
                    }
                }
            } else {
                item(key = "active_control_${session.sessionId}") {
                    ApprovalCard {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = when (session.status) {
                                    PhoneControlSessionStatus.AWAITING_AUTH ->
                                        "请求操作本机"

                                    PhoneControlSessionStatus.AWAITING_EXTERNAL_CONFIRM ->
                                        "等待对外动作确认"

                                    else -> "当前手机操控任务"
                                },
                                modifier = Modifier.weight(1f),
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                            )

                            ApprovalStatusBadge(
                                text = session.status.approvalLabel(),
                                important = awaitingAuthorization ||
                                    awaitingExternalConfirmation,
                            )
                        }

                        SessionIdentity(
                            session = session,
                            nodeName = initiatingPeer?.displayName,
                        )

                        session.harnessPermissionPreset
                            ?.takeIf { it.isNotBlank() }
                            ?.let { preset ->
                                ApprovalField(
                                    label = "工作区权限预设",
                                    value = preset,
                                )
                            }

                        when (session.status) {
                            PhoneControlSessionStatus.AWAITING_AUTH -> {
                                ApprovalNotice(
                                    text = "授权仅针对当前任务。发送消息或发布内容仍需单独确认。",
                                )
                            }

                            PhoneControlSessionStatus.AWAITING_EXTERNAL_CONFIRM -> {
                                ApprovalNotice(
                                    text = "当前任务正在等待对外动作确认，任务级授权不能替代本次确认。",
                                    warning = true,
                                )

                                if (externalAction != null) {
                                    ApprovalField(
                                        label = "待确认动作",
                                        value = externalAction.kind.externalActionLabel(),
                                    )

                                    ApprovalField(
                                        label = "目标应用",
                                        value = externalAction.target.appLabel
                                            ?: externalAction.target.packageName
                                            ?: "未提供",
                                    )
                                }
                            }

                            PhoneControlSessionStatus.AUTHORIZED,
                            PhoneControlSessionStatus.EXECUTING,
                            -> {
                                ApprovalNotice(
                                    text = "本次任务已获授权。可通过下方按钮或悬浮窗上的 × 随时停止。",
                                )
                            }

                            else -> Unit
                        }

                        if (
                            awaitingAuthorization ||
                            awaitingExternalConfirmation
                        ) {
                            Button(
                                onClick = {
                                    operationError = null
                                    showDecisionDialog = true
                                },
                                modifier = Modifier.fillMaxWidth(),
                                enabled = !stopping,
                            ) {
                                Text(
                                    if (awaitingExternalConfirmation) {
                                        "查看对外动作"
                                    } else {
                                        "查看授权请求"
                                    },
                                )
                            }
                        }

                        if (submitting) {
                            ApprovalProgress("已提交选择，等待核心状态更新")
                        }

                        operationError?.let { error ->
                            ApprovalNotice(
                                text = error,
                                warning = true,
                            )
                        }

                        Button(
                            onClick = stopControl,
                            enabled = !stopping,
                            modifier = Modifier.fillMaxWidth(),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = MaterialTheme.colorScheme.error,
                                contentColor = MaterialTheme.colorScheme.onError,
                            ),
                        ) {
                            Text(
                                text = if (stopping) {
                                    "正在停止…"
                                } else {
                                    "立即停止手机操控"
                                },
                            )
                        }
                    }
                }
            }

            item(key = "control_security") {
                ApprovalCard {
                    Text(
                        text = "操控安全检查",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                    )

                    ApprovalCheckRow(
                        label = "系统悬浮窗权限",
                        value = if (systemOverlayGranted) "已授予" else "未授予",
                        available = systemOverlayGranted,
                    )

                    ApprovalCheckRow(
                        label = "核心权限状态",
                        value = overlay.permission.approvalLabel(),
                        available = overlay.permission == OverlayPermissionState.GRANTED,
                    )

                    ApprovalCheckRow(
                        label = "停止悬浮窗",
                        value = if (overlay.visible) "已显示" else "未显示",
                        available = overlay.visible,
                    )

                    ApprovalCheckRow(
                        label = "紧急停止按钮",
                        value = if (
                            overlay.visible && overlay.showingStopButton
                        ) {
                            "已显示"
                        } else {
                            "未显示"
                        },
                        available = overlay.visible && overlay.showingStopButton,
                    )

                    if (session != null && !session.status.isTerminal) {
                        val matchesSession =
                            overlay.activeSessionId == session.sessionId

                        ApprovalCheckRow(
                            label = "悬浮窗会话",
                            value = if (matchesSession) "匹配" else "未匹配",
                            available = matchesSession,
                        )
                    }

                    overlay.reason?.takeIf { it.isNotBlank() }?.let { reason ->
                        Text(
                            text = reason,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }

                    if (!systemOverlayGranted) {
                        OutlinedButton(
                            onClick = openOverlaySettings,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text("前往系统设置授权")
                        }
                    } else if (
                        overlay.permission != OverlayPermissionState.GRANTED
                    ) {
                        ApprovalNotice(
                            text = "系统已授予权限，应用尚未确认权限状态。确认完成前不能批准操控。",
                            warning = true,
                        )
                    }

                    settingsError?.let { error ->
                        ApprovalNotice(
                            text = error,
                            warning = true,
                        )
                    }

                    ApprovalDivider()

                    BridgeApprovalStatus(bridge)

                    ApprovalNotice(
                        text = "系统桥仅提供设备能力，不代表已获得手机操控授权。未连接或不支持的能力不能执行。",
                    )
                }
            }

            item(key = "general_approval_header") {
                ApprovalSectionTitle("其他审批")
            }

            when {
                effectiveApprovals.isEmpty() -> {
                    item(key = "general_approval_empty") {
                        ApprovalCard {
                            Text(
                                text = "暂无其他审批记录",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }

                else -> {
                    items(
                        items = effectiveApprovals,
                        key = { approval -> "approval_${approval.id}" },
                    ) { approval ->
                        GeneralApprovalCard(approval)
                    }
                }
            }

            item(key = "security_policy") {
                ApprovalCard {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "安全规则",
                            modifier = Modifier.weight(1f),
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                        )

                        TextButton(
                            onClick = { showPolicy = !showPolicy },
                        ) {
                            Text(if (showPolicy) "收起" else "查看清单")
                        }
                    }

                    ApprovalNotice(
                        text = "金融与支付类应用及敏感支付页面始终禁止操作，任何任务授权均不能解除限制。",
                        warning = true,
                    )

                    Text(
                        text = "应用内免打扰仅调整通知提示，不影响安全审批、二次确认或停止悬浮窗。",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )

                    if (showPolicy) {
                        ApprovalDivider()

                        Text(
                            text = "金融与支付硬禁清单（只读）",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                        )

                        Text(
                            text = "除以下包名外，核心还会检查应用类别、名称及敏感页面组件。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )

                        val hardBanPackages = remember {
                            FinancialHardBan.HARD_BAN_PACKAGES.sorted()
                        }

                        SelectionContainer {
                            Text(
                                text = hardBanPackages.joinToString("\n"),
                                fontFamily = FontFamily.Monospace,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }

                        ApprovalDivider()

                        Text(
                            text = "用户禁用名单（${state.userBlocklist.size}）",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                        )

                        if (state.userBlocklist.isEmpty()) {
                            Text(
                                text = "暂无自定义禁用规则",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        } else {
                            SelectionContainer {
                                Text(
                                    text = state.userBlocklist
                                        .sorted()
                                        .joinToString("\n"),
                                    fontFamily = FontFamily.Monospace,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                        }
                    }
                }
            }

            item(key = "audit_header") {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "手机操控审计记录",
                        modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                    )

                    if (history.size > 3) {
                        TextButton(
                            onClick = { showHistory = !showHistory },
                        ) {
                            Text(
                                if (showHistory) {
                                    "收起"
                                } else {
                                    "查看全部（${history.size}）"
                                },
                            )
                        }
                    }
                }
            }

            if (history.isEmpty()) {
                item(key = "audit_empty") {
                    ApprovalCard {
                        Text(
                            text = "暂无审计记录",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            } else {
                items(
                    items = if (showHistory) history else history.take(3),
                ) { record ->
                    ControlAuditCard(record)
                }
            }
        }

        if (showDecisionDialog && session != null) {
            when (session.status) {
                PhoneControlSessionStatus.AWAITING_AUTH -> {
                    TaskAuthorizationDialog(
                        session = session,
                        nodeName = initiatingPeer?.displayName,
                        problems = authorizationProblems,
                        overlayPermissionGranted = systemOverlayGranted,
                        actionAvailable = true,
                        submitting = submitting || stopping,
                        error = operationError ?: settingsError,
                        onOpenOverlaySettings = openOverlaySettings,
                        onDismiss = { showDecisionDialog = false },
                        onApprove = { decideTask(true) },
                        onDeny = { decideTask(false) },
                    )
                }

                PhoneControlSessionStatus.AWAITING_EXTERNAL_CONFIRM -> {
                    ExternalConfirmationDialog(
                        session = session,
                        nodeName = initiatingPeer?.displayName,
                        action = externalAction,
                        problems = externalProblems,
                        hardBanned = externalAccess?.hardBanned == true,
                        blocklisted = externalAccess?.blocklisted == true,
                        actionAvailable = onExternalDecision != null,
                        stopAvailable = true,
                        submitting = submitting,
                        stopping = stopping,
                        error = operationError,
                        onDismiss = { showDecisionDialog = false },
                        onApprove = { decideExternal(true) },
                        onDeny = { decideExternal(false) },
                        onStop = stopControl,
                    )
                }

                else -> Unit
            }
        }
    }
}

@Composable
private fun TaskAuthorizationDialog(
    session: PhoneControlSessionState,
    nodeName: String?,
    problems: List<String>,
    overlayPermissionGranted: Boolean,
    actionAvailable: Boolean,
    submitting: Boolean,
    error: String?,
    onOpenOverlaySettings: () -> Unit,
    onDismiss: () -> Unit,
    onApprove: () -> Unit,
    onDeny: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            dismissOnBackPress = true,
            dismissOnClickOutside = false,
            securePolicy = SecureFlagPolicy.SecureOn,
        ),
        title = {
            Text(
                text = "手机操控授权",
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                ApprovalNotice(
                    text = "对方请求在本机执行操作。请核实发起节点、任务及具体用途。",
                    warning = true,
                )

                SessionIdentity(
                    session = session,
                    nodeName = nodeName,
                )

                ApprovalField(
                    label = "授权范围",
                    value = "仅限当前任务，任务终止后授权失效。",
                )

                Text(
                    text = "• 操控期间必须保持停止悬浮窗可见。\n" +
                        "• 点击悬浮窗上的 × 可立即停止操控。\n" +
                        "• 发送消息及发布内容需要再次确认。\n" +
                        "• 金融与支付类操作始终禁止。",
                    style = MaterialTheme.typography.bodyMedium,
                )

                if (problems.isNotEmpty()) {
                    ApprovalNotice(
                        text = problems.joinToString("\n") { "• $it" },
                        warning = true,
                    )
                }

                if (!overlayPermissionGranted) {
                    OutlinedButton(
                        onClick = onOpenOverlaySettings,
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !submitting,
                    ) {
                        Text("检查悬浮窗权限")
                    }
                }

                if (!actionAvailable) {
                    ApprovalNotice(
                        text = "任务授权接口尚未接入，当前不能提交审批决定。",
                        warning = true,
                    )
                }

                error?.let {
                    ApprovalNotice(
                        text = it,
                        warning = true,
                    )
                }

                if (submitting) {
                    ApprovalProgress("正在处理，请等待状态更新")
                }

                TextButton(
                    onClick = onDismiss,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("稍后处理（不会授权）")
                }
            }
        },
        confirmButton = {
            Button(
                onClick = onApprove,
                enabled = actionAvailable &&
                    problems.isEmpty() &&
                    overlayPermissionGranted &&
                    !submitting,
            ) {
                Text("仅允许本次任务")
            }
        },
        dismissButton = {
            TextButton(
                onClick = onDeny,
                enabled = actionAvailable && !submitting,
            ) {
                Text(
                    text = "拒绝",
                    color = if (actionAvailable && !submitting) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                )
            }
        },
    )
}

@Composable
private fun ExternalConfirmationDialog(
    session: PhoneControlSessionState,
    nodeName: String?,
    action: PhoneControlActionRequest?,
    problems: List<String>,
    hardBanned: Boolean,
    blocklisted: Boolean,
    actionAvailable: Boolean,
    stopAvailable: Boolean,
    submitting: Boolean,
    stopping: Boolean,
    error: String?,
    onDismiss: () -> Unit,
    onApprove: () -> Unit,
    onDeny: () -> Unit,
    onStop: () -> Unit,
) {
    val isPost = action?.kind == PhoneControlActionKind.POST_CONTENT

    AlertDialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            dismissOnBackPress = true,
            dismissOnClickOutside = false,
            securePolicy = SecureFlagPolicy.SecureOn,
        ),
        title = {
            Text(
                text = when (action?.kind) {
                    PhoneControlActionKind.SEND_MESSAGE -> "发送消息前再次确认"
                    PhoneControlActionKind.POST_CONTENT -> "发布内容前再次确认"
                    else -> "对外动作二次确认"
                },
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                ApprovalNotice(
                    text = "这不是任务授权。以下动作可能向他人发送信息或公开发布内容，请单独核实。",
                    warning = true,
                )

                SessionIdentity(
                    session = session,
                    nodeName = nodeName,
                )

                if (action != null) {
                    ApprovalDivider()

                    ApprovalField(
                        label = "动作类型",
                        value = action.kind.externalActionLabel(),
                    )

                    ApprovalField(
                        label = "目标应用",
                        value = action.target.appLabel
                            ?.takeIf { it.isNotBlank() }
                            ?: "未提供应用名称",
                    )

                    ApprovalField(
                        label = "应用包名",
                        value = action.target.packageName
                            ?.takeIf { it.isNotBlank() }
                            ?: "未提供",
                        monospace = true,
                    )

                    ApprovalField(
                        label = "动作编号",
                        value = action.actionId.ifBlank { "未提供" },
                        monospace = true,
                    )

                    Text(
                        text = if (isPost) "发布内容摘要" else "发送内容摘要",
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                    )

                    Surface(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(10.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant,
                    ) {
                        SelectionContainer {
                            Text(
                                text = action.summary.ifBlank { "未提供内容摘要" },
                                modifier = Modifier.padding(12.dp),
                                style = MaterialTheme.typography.bodyLarge,
                            )
                        }
                    }

                    // TODO: 核心提供不可变的完整发送内容及接收方、发布范围后，
                    // 在此独立展示，不能将应用包名当作消息接收方。
                    Text(
                        text = "请核对内容及实际接收对象。信息不完整或与预期不符时，请拒绝本次动作。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                if (hardBanned) {
                    ApprovalNotice(
                        text = "目标命中金融或支付类硬禁规则，禁止执行。",
                        warning = true,
                    )
                } else if (blocklisted) {
                    ApprovalNotice(
                        text = "目标应用位于用户禁用名单，禁止执行。",
                        warning = true,
                    )
                }

                if (problems.isNotEmpty()) {
                    ApprovalNotice(
                        text = problems.joinToString("\n") { "• $it" },
                        warning = true,
                    )
                }

                if (!actionAvailable) {
                    ApprovalNotice(
                        text = "对外动作确认接口尚未接入，当前不能批准发送或发布。",
                        warning = true,
                    )
                }

                error?.let {
                    ApprovalNotice(
                        text = it,
                        warning = true,
                    )
                }

                if (submitting) {
                    ApprovalProgress("正在提交本次动作的确认决定")
                }

                OutlinedButton(
                    onClick = onStop,
                    enabled = stopAvailable && !stopping,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = if (stopping) "正在停止…" else "停止整个操控任务",
                        color = if (stopAvailable && !stopping) {
                            MaterialTheme.colorScheme.error
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                    )
                }

                TextButton(
                    onClick = onDismiss,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("稍后处理（不会发送）")
                }
            }
        },
        confirmButton = {
            if (!hardBanned && !blocklisted) {
                Button(
                    onClick = onApprove,
                    enabled = actionAvailable &&
                        action != null &&
                        problems.isEmpty() &&
                        !submitting &&
                        !stopping,
                ) {
                    Text(
                        when (action?.kind) {
                            PhoneControlActionKind.SEND_MESSAGE -> "确认本次发送"
                            PhoneControlActionKind.POST_CONTENT -> "确认本次发布"
                            else -> "确认本次动作"
                        },
                    )
                }
            }
        },
        dismissButton = {
            TextButton(
                onClick = onDeny,
                enabled = actionAvailable &&
                    action != null &&
                    !submitting &&
                    !stopping,
            ) {
                Text("拒绝本次动作")
            }
        },
    )
}

@Composable
private fun SessionIdentity(
    session: PhoneControlSessionState,
    nodeName: String?,
) {
    if (!nodeName.isNullOrBlank()) {
        ApprovalField(
            label = "发起节点",
            value = nodeName,
        )
    }

    ApprovalField(
        label = "发起节点 ID",
        value = session.initiatingNodeId.ifBlank { "未提供" },
        monospace = true,
    )

    ApprovalField(
        label = "任务 ID",
        value = session.taskId.ifBlank { "未提供" },
        monospace = true,
    )

    ApprovalField(
        label = "操作用途",
        value = session.purpose.ifBlank { "未提供操作用途" },
    )
}

@Composable
private fun GeneralApprovalCard(
    approval: ApprovalSummary,
) {
    var expanded by rememberSaveable(approval.id) {
        mutableStateOf(false)
    }

    ApprovalCard {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = approval.title.ifBlank { "未命名审批" },
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Medium,
            )

            ApprovalStatusBadge(
                text = approval.status.generalApprovalStatusLabel(),
                important = approval.status.lowercase() in setOf(
                    "pending",
                    "requested",
                    "awaiting_approval",
                ),
            )
        }

        ApprovalField(
            label = "来源节点",
            value = approval.sourceNode.ifBlank { "未提供" },
        )

        ApprovalField(
            label = "风险等级",
            value = approval.risk.approvalRiskLabel(),
        )

        if (expanded) {
            ApprovalField(
                label = "审批类型",
                value = approval.kind.ifBlank { "未提供" },
            )

            ApprovalField(
                label = "审批 ID",
                value = approval.id,
                monospace = true,
            )

            // TODO: 接入普通工作区审批的实际详情及决定接口。
            // 手机操控和对外发送不可使用通用审批按钮批准。
            ApprovalNotice(
                text = "当前仅展示审批摘要，尚未接入此类审批的处理接口。",
            )
        }

        TextButton(
            onClick = { expanded = !expanded },
            modifier = Modifier.align(Alignment.End),
        ) {
            Text(if (expanded) "收起详情" else "查看详情")
        }
    }
}

@Composable
private fun ControlAuditCard(
    record: PhoneControlAuditRecord,
) {
    var expanded by remember(
        record.sessionId,
        record.recordedAtIso,
        record.status,
    ) {
        mutableStateOf(false)
    }

    ApprovalCard {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            ApprovalStatusBadge(
                text = record.status.approvalLabel(),
                important = record.status == PhoneControlSessionStatus.DENIED ||
                    record.status == PhoneControlSessionStatus.STOPPED ||
                    record.status == PhoneControlSessionStatus.INTERRUPTED ||
                    record.status == PhoneControlSessionStatus.TIMED_OUT,
            )

            Text(
                text = formatApprovalTime(record.recordedAtIso),
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        ApprovalField(
            label = "任务 ID",
            value = record.taskId,
            monospace = true,
        )

        if (!record.reason.isNullOrBlank()) {
            ApprovalField(
                label = "处理说明",
                value = record.reason.orEmpty(),
            )
        }

        if (expanded) {
            ApprovalField(
                label = "发起节点 ID",
                value = record.initiatingNodeId,
                monospace = true,
            )

            ApprovalField(
                label = "会话 ID",
                value = record.sessionId,
                monospace = true,
            )

            record.stopSource?.let { source ->
                ApprovalField(
                    label = "停止来源",
                    value = source.approvalLabel(),
                )
            }

            ApprovalField(
                label = "已取消动作",
                value = "${record.cancelledActionCount} 项",
            )
        }

        TextButton(
            onClick = { expanded = !expanded },
            modifier = Modifier.align(Alignment.End),
        ) {
            Text(if (expanded) "收起详情" else "查看详情")
        }
    }
}

@Composable
private fun BridgeApprovalStatus(
    bridge: SystemBridgeStatus,
) {
    val connected = bridge.state == SystemBridgeState.CONNECTED &&
        bridge.mode != SystemBridgeMode.NONE

    ApprovalCheckRow(
        label = bridge.mode.approvalLabel(),
        value = if (
            bridge.mode == SystemBridgeMode.NONE &&
            bridge.state == SystemBridgeState.CONNECTED
        ) {
            "未选择接入方式"
        } else {
            bridge.state.approvalLabel()
        },
        available = connected,
    )

    if (connected) {
        val availableCount = bridge.capabilities.count { capability ->
            capability !in bridge.unsupportedCapabilities
        }

        Text(
            text = "可用能力 $availableCount 项，不支持 ${bridge.unsupportedCapabilities.size} 项。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    } else {
        Text(
            text = "当前不能使用依赖系统桥的操作。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }

    bridge.errorReason?.takeIf { it.isNotBlank() }?.let { reason ->
        Text(
            text = reason,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun ApprovalCard(
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    OutlinedCard(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            content = content,
        )
    }
}

@Composable
private fun ApprovalSectionTitle(
    title: String,
) {
    Text(
        text = title,
        modifier = Modifier.padding(top = 6.dp),
        style = MaterialTheme.typography.titleMedium,
        fontWeight = FontWeight.SemiBold,
    )
}

@Composable
private fun ApprovalCounter(
    title: String,
    value: String,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = value,
            style = MaterialTheme.typography.headlineSmall,
            fontWeight = FontWeight.SemiBold,
            color = MaterialTheme.colorScheme.primary,
        )

        Text(
            text = title,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun ApprovalField(
    label: String,
    value: String,
    monospace: Boolean = false,
) {
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        SelectionContainer {
            Text(
                text = value.ifBlank { "未提供" },
                style = MaterialTheme.typography.bodyMedium,
                fontFamily = if (monospace) FontFamily.Monospace else null,
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
    }
}

@Composable
private fun ApprovalCheckRow(
    label: String,
    value: String,
    available: Boolean,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            text = label,
            modifier = Modifier.weight(1f),
            style = MaterialTheme.typography.bodyMedium,
        )

        Text(
            text = value,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
            color = if (available) {
                MaterialTheme.colorScheme.primary
            } else {
                MaterialTheme.colorScheme.onSurfaceVariant
            },
        )
    }
}

@Composable
private fun ApprovalStatusBadge(
    text: String,
    important: Boolean,
) {
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = if (important) {
            MaterialTheme.colorScheme.errorContainer
        } else {
            MaterialTheme.colorScheme.secondaryContainer
        },
        contentColor = if (important) {
            MaterialTheme.colorScheme.onErrorContainer
        } else {
            MaterialTheme.colorScheme.onSecondaryContainer
        },
    ) {
        Text(
            text = text,
            modifier = Modifier.padding(
                horizontal = 9.dp,
                vertical = 5.dp,
            ),
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.Medium,
        )
    }
}

@Composable
private fun ApprovalNotice(
    text: String,
    warning: Boolean = false,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(10.dp),
        color = if (warning) {
            MaterialTheme.colorScheme.errorContainer
        } else {
            MaterialTheme.colorScheme.surfaceVariant
        },
        contentColor = if (warning) {
            MaterialTheme.colorScheme.onErrorContainer
        } else {
            MaterialTheme.colorScheme.onSurfaceVariant
        },
    ) {
        Text(
            text = text,
            modifier = Modifier.padding(12.dp),
            style = MaterialTheme.typography.bodyMedium,
        )
    }
}

@Composable
private fun ApprovalProgress(
    text: String,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        CircularProgressIndicator(
            modifier = Modifier.size(18.dp),
            strokeWidth = 2.dp,
        )

        Spacer(Modifier.width(10.dp))

        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun ApprovalDivider() {
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .height(1.dp),
        color = MaterialTheme.colorScheme.outlineVariant,
    ) {
        Spacer(Modifier.height(1.dp))
    }
}

private fun hasSystemOverlayPermission(
    context: Context,
): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        runCatching {
            Settings.canDrawOverlays(context)
        }.getOrDefault(false)
    } else {
        true
    }
}

private fun OverlayState.isAvailableFor(
    sessionId: String,
): Boolean {
    return sessionId.isNotBlank() &&
        permission == OverlayPermissionState.GRANTED &&
        visible &&
        showingStopButton &&
        activeSessionId == sessionId
}

private fun overlayApprovalProblems(
    session: PhoneControlSessionState,
    overlay: OverlayState,
    systemPermissionGranted: Boolean,
): List<String> = buildList {
    if (!systemPermissionGranted) {
        add("尚未获得系统悬浮窗权限。")
    }

    if (overlay.permission != OverlayPermissionState.GRANTED) {
        add("核心尚未确认悬浮窗权限。")
    }

    if (session.status == PhoneControlSessionStatus.AWAITING_AUTH) {
        // 首次任务级授权审批前真实悬浮窗尚未挂载；此处要求系统与核心均已确认权限，
        // 点击批准后由核心调用 showForSession() 成功挂载悬浮窗才会进入 AUTHORIZED。
        return@buildList
    }

    if (!overlay.visible) {
        add("停止悬浮窗尚未显示，不能继续手机操控。")
    } else {
        if (!overlay.showingStopButton) {
            add("悬浮窗缺少可用的停止按钮。")
        }

        if (overlay.activeSessionId != session.sessionId) {
            add("悬浮窗与当前授权会话不匹配。")
        }
    }
}

private fun PhoneControlSessionStatus.approvalLabel(): String = when (this) {
    PhoneControlSessionStatus.REQUESTED -> "已请求"
    PhoneControlSessionStatus.AWAITING_AUTH -> "等待授权"
    PhoneControlSessionStatus.AUTHORIZED -> "已授权"
    PhoneControlSessionStatus.EXECUTING -> "执行中"
    PhoneControlSessionStatus.AWAITING_EXTERNAL_CONFIRM -> "等待二次确认"
    PhoneControlSessionStatus.COMPLETED -> "已完成"
    PhoneControlSessionStatus.DENIED -> "已拒绝"
    PhoneControlSessionStatus.TIMED_OUT -> "已超时"
    PhoneControlSessionStatus.STOPPED -> "已停止"
    PhoneControlSessionStatus.INTERRUPTED -> "已中断"
}

private fun PhoneControlStopSource.approvalLabel(): String = when (this) {
    PhoneControlStopSource.AGENT_COMPLETED -> "任务执行完成"
    PhoneControlStopSource.OVERLAY_STOP_BUTTON -> "点击悬浮窗停止按钮"
    PhoneControlStopSource.OVERLAY_PERMISSION_REVOKED -> "悬浮窗权限被撤销"
    PhoneControlStopSource.USER_IN_APP_STOP -> "用户在应用内停止"
    PhoneControlStopSource.REMOTE_STOP -> "远端请求停止"
    PhoneControlStopSource.BRIDGE_DISCONNECTED -> "系统桥断开"
    PhoneControlStopSource.PEER_DISCONNECTED -> "节点连接断开"
    PhoneControlStopSource.PEER_TRUST_REVOKED -> "节点信任被撤销"
    PhoneControlStopSource.AUTH_TIMEOUT -> "授权超时"
    PhoneControlStopSource.EMERGENCY_STOP -> "紧急停止"
    PhoneControlStopSource.SYSTEM_ERROR -> "系统错误"
}

private fun OverlayPermissionState.approvalLabel(): String = when (this) {
    OverlayPermissionState.GRANTED -> "已授予"
    OverlayPermissionState.DENIED -> "未授予"
    OverlayPermissionState.UNKNOWN -> "尚未确认"
}

private fun SystemBridgeMode.approvalLabel(): String = when (this) {
    SystemBridgeMode.SHIZUKU -> "Shizuku 系统桥"
    SystemBridgeMode.ADB_PC -> "电脑 ADB 系统桥"
    SystemBridgeMode.ADB_WIRELESS -> "无线调试系统桥"
    SystemBridgeMode.NONE -> "系统桥"
}

private fun SystemBridgeState.approvalLabel(): String = when (this) {
    SystemBridgeState.CONNECTED -> "已连接"
    SystemBridgeState.DISCONNECTED -> "未连接"
    SystemBridgeState.RECOVERING -> "恢复中"
    SystemBridgeState.NEEDS_REACTIVATION -> "需要重新激活"
    SystemBridgeState.UNSUPPORTED -> "设备不支持"
    SystemBridgeState.PERMISSION_DENIED -> "权限被拒绝"
}

private fun PhoneControlActionKind.externalActionLabel(): String = when (this) {
    PhoneControlActionKind.SEND_MESSAGE -> "发送聊天消息"
    PhoneControlActionKind.POST_CONTENT -> "发布内容"
    else -> "非对外发送动作"
}

private fun String.generalApprovalStatusLabel(): String = when (trim().lowercase()) {
    "pending", "requested", "awaiting_approval" -> "待审批"
    "approved", "accepted" -> "已批准"
    "denied", "rejected" -> "已拒绝"
    "cancelled", "canceled" -> "已取消"
    "expired", "timed_out" -> "已过期"
    "completed" -> "已完成"
    "" -> "状态未知"
    else -> "其他状态：$this"
}

private fun String.approvalRiskLabel(): String = when (trim().lowercase()) {
    "low" -> "低风险"
    "medium", "moderate" -> "中风险"
    "high" -> "高风险"
    "critical" -> "极高风险"
    "" -> "尚未评估"
    else -> this
}

private fun formatApprovalTime(
    raw: String,
): String {
    if (raw.isBlank()) return "时间未知"

    return runCatching {
        Instant.parse(raw)
            .atZone(ZoneId.systemDefault())
            .format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss"))
    }.getOrDefault(raw)
}