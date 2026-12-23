package ai.nexuscore.mobile.ui.screens

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.core.bridge.SystemBridgeProbeReport
import ai.nexuscore.mobile.core.models.SystemBridgeCapability
import ai.nexuscore.mobile.core.models.SystemBridgeMode
import ai.nexuscore.mobile.core.models.SystemBridgeState
import ai.nexuscore.mobile.core.models.SystemBridgeStatus
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState

@Composable
fun BridgeStatusScreen(
    state: AppUiState,
    actions: AppActions,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val status = state.bridgeStatus
    val hasActiveSession = state.activeControlSession?.status?.isTerminal == false

    var pendingMode by remember(status.mode, hasActiveSession) {
        mutableStateOf<SystemBridgeMode?>(null)
    }

    val canSelectMode = !hasActiveSession

    val canRecover = status.mode != SystemBridgeMode.NONE &&
        status.mode.isSupportedByAndroidVersion() &&
        status.state == SystemBridgeState.DISCONNECTED

    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(
            start = 16.dp,
            end = 16.dp,
            top = 20.dp,
            bottom = 32.dp,
        ),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item(key = "header") {
            Column(
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = "系统桥状态",
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.Bold,
                )
                Text(
                    text = "查看系统桥连接情况、接入方式和设备支持的能力。",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        item(key = "connection_status") {
            BridgeConnectionCard(
                status = status,
                canRecover = canRecover,
                onRecover = {
                    if (canRecover) {
                        actions.onRecoverBridge()
                    }
                },
                onProbe = actions::onProbeBridge,
            )
        }

        item(key = "probe_report") {
            BridgeProbeReportCard(
                report = state.bridgeProbeReport,
                onProbe = actions::onProbeBridge,
            )
        }

        item(key = "mode_selection") {
            BridgeSection(title = "接入方式") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .selectableGroup(),
                ) {
                    SystemBridgeMode.entries.forEach { mode ->
                        BridgeModeOption(
                            mode = mode,
                            selected = status.mode == mode,
                            enabled = canSelectMode &&
                                mode.isSupportedByAndroidVersion(),
                            onSelect = {
                                if (mode != status.mode && canSelectMode) {
                                    pendingMode = mode
                                }
                            },
                        )
                    }
                }

                when {
                    hasActiveSession -> {
                        BridgeNotice(
                            text = "当前有尚未结束的手机操控任务，请先结束任务再切换接入方式。",
                            isWarning = true,
                        )
                    }

                    else -> {
                        Text(
                            text = "选择接入方式不会自动取得系统权限，也不代表系统桥已连接。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }

        item(key = "activation_guide") {
            BridgeActivationGuide(
                mode = status.mode,
                bridgeState = status.state,
                onOpenDeveloperSettings = {
                    openDeveloperSettings(context)
                },
            )
        }

        item(key = "capabilities") {
            BridgeCapabilitiesCard(status = status)
        }

        item(key = "security") {
            BridgeSection(title = "权限与安全") {
                BridgeSafetyItem(
                    title = "系统桥不等于手机操控授权",
                    description = "即使系统桥已经连接，每项手机操控任务仍需在本机单独批准。",
                )

                BridgeSafetyItem(
                    title = "悬浮窗必须持续可见",
                    description = "未获得悬浮窗权限或停止按钮无法显示时，不允许开启手机操控。",
                )

                BridgeSafetyItem(
                    title = "对外发送需要再次确认",
                    description = "发送聊天消息、发布内容等对外操作，需要单独确认，不随任务授权自动放行。",
                )

                BridgeSafetyItem(
                    title = "金融与支付操作始终禁止",
                    description = "系统桥、CLI 权限和任务授权均不能绕过金融与支付硬禁规则。",
                )
            }
        }
    }

    pendingMode?.let { mode ->
        AlertDialog(
            onDismissRequest = {
                pendingMode = null
            },
            title = {
                Text(
                    text = if (mode == SystemBridgeMode.NONE) {
                        "停用系统桥？"
                    } else {
                        "切换接入方式？"
                    },
                )
            },
            text = {
                Column(
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        text = "当前方式：${status.mode.displayName()}",
                        style = MaterialTheme.typography.bodyMedium,
                    )

                    Text(
                        text = "目标方式：${mode.displayName()}",
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                    )

                    Text(
                        text = if (mode == SystemBridgeMode.NONE) {
                            "停用后，依赖系统桥的操作将不可用。"
                        } else {
                            "切换后将重置当前连接状态，需要按照接入指引重新激活。切换操作不会自动授予任何系统权限。"
                        },
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            },
            confirmButton = {
                TextButton(
                    enabled = canSelectMode &&
                        mode.isSupportedByAndroidVersion(),
                    onClick = {
                        if (canSelectMode && mode != status.mode) {
                            actions.onSelectBridgeMode(mode)
                        }
                        pendingMode = null
                    },
                ) {
                    Text(
                        text = if (mode == SystemBridgeMode.NONE) {
                            "确认停用"
                        } else {
                            "确认切换"
                        },
                    )
                }
            },
            dismissButton = {
                TextButton(
                    onClick = {
                        pendingMode = null
                    },
                ) {
                    Text("取消")
                }
            },
        )
    }
}

@Composable
private fun BridgeConnectionCard(
    status: SystemBridgeStatus,
    canRecover: Boolean,
    onRecover: () -> Unit,
    onProbe: () -> Unit,
) {
    val connected = status.isActuallyConnected()
    val recovering = status.state == SystemBridgeState.RECOVERING &&
        status.mode != SystemBridgeMode.NONE

    val statusColor = when {
        connected -> MaterialTheme.colorScheme.primary

        status.state == SystemBridgeState.PERMISSION_DENIED ||
            status.state == SystemBridgeState.NEEDS_REACTIVATION ||
            status.state == SystemBridgeState.UNSUPPORTED -> {
            MaterialTheme.colorScheme.error
        }

        recovering -> MaterialTheme.colorScheme.tertiary

        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }

    val statusText = when {
        status.mode == SystemBridgeMode.NONE -> "未启用"
        !status.mode.isSupportedByAndroidVersion() -> "当前系统不支持"
        else -> status.state.displayName()
    }

    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = "当前连接",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )

                    Text(
                        text = status.mode.displayName(),
                        style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.SemiBold,
                    )
                }

                Spacer(modifier = Modifier.width(12.dp))

                BridgeStatusBadge(
                    text = statusText,
                    color = statusColor,
                    loading = recovering,
                )
            }

            BridgeDivider()

            BridgeInfoRow(
                label = "自动恢复尝试",
                value = "${status.autoRecoverAttempt} 次",
            )

            BridgeInfoRow(
                label = "当前可用能力",
                value = "${status.availableCapabilityCount()} / ${SystemBridgeCapability.entries.size}",
            )

            if (!status.errorReason.isNullOrBlank()) {
                BridgeNotice(
                    text = status.errorReason.orEmpty(),
                    isWarning = status.state == SystemBridgeState.PERMISSION_DENIED ||
                        status.state == SystemBridgeState.NEEDS_REACTIVATION ||
                        status.state == SystemBridgeState.UNSUPPORTED,
                )
            } else {
                Text(
                    text = status.connectionDescription(),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            if (status.mode != SystemBridgeMode.NONE) {
                when (status.state) {
                    SystemBridgeState.DISCONNECTED -> {
                        Button(
                            modifier = Modifier.fillMaxWidth(),
                            enabled = canRecover,
                            onClick = onRecover,
                        ) {
                            Text("尝试恢复连接")
                        }
                    }

                    SystemBridgeState.RECOVERING -> {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                strokeWidth = 2.dp,
                            )

                            Spacer(modifier = Modifier.width(10.dp))

                            Text(
                                text = "正在恢复连接，等待系统桥返回状态",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }

                    SystemBridgeState.NEEDS_REACTIVATION -> {
                        Text(
                            text = "自动恢复未成功，请按照下方指引重新激活。",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }

                    SystemBridgeState.PERMISSION_DENIED -> {
                        Text(
                            text = "系统权限未授予，请检查对应服务的授权状态。",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }

                    SystemBridgeState.UNSUPPORTED -> {
                        Text(
                            text = "当前接入方式不可用，请选择其他方式。",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }

                    SystemBridgeState.CONNECTED -> Unit
                }
            }

            OutlinedButton(
                modifier = Modifier.fillMaxWidth(),
                onClick = onProbe,
            ) {
                Text("重新探测环境 / Re-probe Environment")
            }
        }
    }
}

@Composable
private fun BridgeProbeReportCard(
    report: SystemBridgeProbeReport?,
    onProbe: () -> Unit,
) {
    BridgeSection(title = "环境探测结果 / Environment Probe") {
        if (report == null) {
            Text(
                text = "尚未执行环境探测，点击下方按钮读取公开系统状态。 / Probe not run yet.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            OutlinedButton(modifier = Modifier.fillMaxWidth(), onClick = onProbe) {
                Text("立即探测 / Probe Now")
            }
            return@BridgeSection
        }

        val snap = report.snapshot
        BridgeInfoRow(
            label = "Android API",
            value = "API ${snap.sdkInt}",
        )
        BridgeInfoRow(
            label = "Shizuku 应用 / App",
            value = if (snap.shizukuInstalled) "已装 (${snap.shizukuVersion ?: "未知"})" else "未安装 / Missing",
        )
        BridgeInfoRow(
            label = "Shizuku SDK 绑定",
            value = if (snap.shizukuSdkIntegrated) "已集成 / Integrated" else "未集成（不可用）/ Not bundled",
        )
        BridgeInfoRow(
            label = "开发者选项 / Dev Options",
            value = probeFlagLabel(snap.developerOptionsEnabled),
        )
        BridgeInfoRow(
            label = "USB 调试 / USB ADB",
            value = probeFlagLabel(snap.usbAdbEnabled),
        )
        BridgeInfoRow(
            label = "无线调试 / Wireless ADB",
            value = if (snap.sdkInt < Build.VERSION_CODES.R) "API < 30 不支持" else probeFlagLabel(snap.wirelessDebuggingEnabled),
        )
        BridgeNotice(text = "${report.summaryZh}\n${report.summaryEn}")
        if (snap.probeErrors.isNotEmpty()) {
            BridgeNotice(text = snap.probeErrors.joinToString("\n"), isWarning = true)
        }
    }
}

private fun probeFlagLabel(value: Boolean?): String = when (value) {
    true -> "已开启 / On"
    false -> "未开启 / Off"
    null -> "不可读 / Unknown"
}

@Composable
private fun BridgeModeOption(
    mode: SystemBridgeMode,
    selected: Boolean,
    enabled: Boolean,
    onSelect: () -> Unit,
) {
    val supported = mode.isSupportedByAndroidVersion()

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .selectable(
                selected = selected,
                enabled = enabled,
                role = Role.RadioButton,
                onClick = onSelect,
            )
            .padding(vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(
            selected = selected,
            enabled = enabled,
            onClick = null,
        )

        Spacer(modifier = Modifier.width(12.dp))

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = mode.displayName(),
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = if (selected) {
                    FontWeight.SemiBold
                } else {
                    FontWeight.Normal
                },
                color = when {
                    !supported -> MaterialTheme.colorScheme.onSurfaceVariant
                    selected -> MaterialTheme.colorScheme.primary
                    else -> MaterialTheme.colorScheme.onSurface
                },
            )

            Text(
                text = if (supported) {
                    mode.description()
                } else {
                    "需要 Android 11 或更高版本，当前系统不支持。"
                },
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        if (selected) {
            Spacer(modifier = Modifier.width(8.dp))

            Text(
                text = "当前",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.primary,
            )
        }
    }
}

@Composable
private fun BridgeActivationGuide(
    mode: SystemBridgeMode,
    bridgeState: SystemBridgeState,
    onOpenDeveloperSettings: () -> Unit,
) {
    BridgeSection(
        title = if (bridgeState == SystemBridgeState.CONNECTED &&
            mode != SystemBridgeMode.NONE
        ) {
            "连接说明"
        } else {
            "接入指引"
        },
    ) {
        when (mode) {
            SystemBridgeMode.NONE -> {
                Text(
                    text = "尚未选择系统桥接入方式。",
                    style = MaterialTheme.typography.bodyMedium,
                )

                Text(
                    text = "如果只需要连接电脑或服务器、查看任务和会话，可以保持系统桥关闭。需要使用系统级能力时，再选择合适的接入方式。",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            SystemBridgeMode.SHIZUKU -> {
                BridgeGuideStep(
                    number = 1,
                    text = "确认设备已安装可信来源的 Shizuku，并在其应用内检查服务运行状态。",
                )

                BridgeGuideStep(
                    number = 2,
                    text = "在 Shizuku 的应用授权管理中检查本应用的授权状态。",
                )

                BridgeGuideStep(
                    number = 3,
                    text = "返回本页查看实际连接结果。设备重启后，服务可能需要重新启动。",
                )

                BridgeNotice(
                    text = "仅安装 Shizuku 或选择该模式，不代表服务已连接。实际可用能力以系统桥返回结果为准。",
                )

                // TODO：待真实 Shizuku 适配器接入后，通过 AppActions 请求服务绑定与授权。
            }

            SystemBridgeMode.ADB_PC -> {
                BridgeGuideStep(
                    number = 1,
                    text = "使用数据线连接自己的可信电脑，在手机开发者选项中检查 USB 调试设置。",
                )

                BridgeGuideStep(
                    number = 2,
                    text = "核对电脑身份，只对可信电脑确认系统显示的 USB 调试授权。",
                )

                BridgeGuideStep(
                    number = 3,
                    text = "在配套桌面端完成系统桥激活，再返回本页检查连接状态。",
                )

                OutlinedButton(
                    modifier = Modifier.fillMaxWidth(),
                    onClick = onOpenDeveloperSettings,
                ) {
                    Text("打开开发者选项")
                }

                BridgeNotice(
                    text = "请勿向陌生电脑授予调试权限。不再使用时，建议关闭 USB 调试并撤销不需要的授权。",
                )

                // TODO：待电脑 ADB 适配器提供正式激活流程后，展示对应的真实激活信息。
            }

            SystemBridgeMode.ADB_WIRELESS -> {
                if (mode.isSupportedByAndroidVersion()) {
                    BridgeGuideStep(
                        number = 1,
                        text = "确认设备已连接可信网络，并在开发者选项中检查无线调试设置。",
                    )

                    BridgeGuideStep(
                        number = 2,
                        text = "按照系统提供的无线调试配对流程，与自己的可信设备完成配对。",
                    )

                    BridgeGuideStep(
                        number = 3,
                        text = "完成系统桥激活后返回本页。网络变化或设备重启可能导致连接失效。",
                    )

                    OutlinedButton(
                        modifier = Modifier.fillMaxWidth(),
                        onClick = onOpenDeveloperSettings,
                    ) {
                        Text("打开开发者选项")
                    }

                    BridgeNotice(
                        text = "请勿在公共网络中开启无线调试，也不要将配对码提供给他人。使用结束后建议关闭无线调试。",
                    )

                    // TODO：待无线调试适配器接入后，通过 AppActions 提供真实配对与激活入口。
                } else {
                    BridgeNotice(
                        text = "无线调试需要 Android 11 或更高版本。请改用其他接入方式。",
                        isWarning = true,
                    )
                }
            }
        }
    }
}

@Composable
private fun BridgeCapabilitiesCard(
    status: SystemBridgeStatus,
) {
    BridgeSection(title = "设备能力") {
        Text(
            text = "仅在系统桥已连接且明确支持对应能力时，才显示为可用。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        val capabilities = SystemBridgeCapability.entries

        Column(
            modifier = Modifier.fillMaxWidth(),
        ) {
            capabilities.forEachIndexed { index, capability ->
                BridgeCapabilityRow(
                    capability = capability,
                    availability = status.availabilityOf(capability),
                )

                if (index != capabilities.lastIndex) {
                    BridgeDivider()
                }
            }
        }

        if (!status.isActuallyConnected()) {
            BridgeNotice(
                text = "系统桥当前未连接，依赖系统桥的操作暂不可用。",
            )
        } else if (status.availableCapabilityCount() == 0) {
            BridgeNotice(
                text = "系统桥已连接，但未报告任何可用能力。",
                isWarning = true,
            )
        }
    }
}

@Composable
private fun BridgeCapabilityRow(
    capability: SystemBridgeCapability,
    availability: BridgeCapabilityAvailability,
) {
    val availabilityColor = when (availability) {
        BridgeCapabilityAvailability.AVAILABLE -> {
            MaterialTheme.colorScheme.primary
        }

        BridgeCapabilityAvailability.UNSUPPORTED -> {
            MaterialTheme.colorScheme.error
        }

        BridgeCapabilityAvailability.DISCONNECTED,
        BridgeCapabilityAvailability.UNKNOWN -> {
            MaterialTheme.colorScheme.onSurfaceVariant
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = capability.displayName(),
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
            )

            Text(
                text = capability.description(),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        Spacer(modifier = Modifier.width(12.dp))

        BridgeStatusBadge(
            text = availability.label,
            color = availabilityColor,
        )
    }
}

@Composable
private fun BridgeSection(
    title: String,
    content: @Composable ColumnScope.() -> Unit,
) {
    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
            )

            content()
        }
    }
}

@Composable
private fun BridgeStatusBadge(
    text: String,
    color: Color,
    loading: Boolean = false,
) {
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = color.copy(alpha = 0.10f),
        contentColor = color,
    ) {
        Row(
            modifier = Modifier.padding(
                horizontal = 10.dp,
                vertical = 6.dp,
            ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (loading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(12.dp),
                    strokeWidth = 1.5.dp,
                    color = color,
                )
            } else {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .background(
                            color = color,
                            shape = CircleShape,
                        ),
                )
            }

            Text(
                text = text,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.Medium,
            )
        }
    }
}

@Composable
private fun BridgeInfoRow(
    label: String,
    value: String,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            modifier = Modifier.weight(1f),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        Spacer(modifier = Modifier.width(12.dp))

        Text(
            text = value,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
        )
    }
}

@Composable
private fun BridgeGuideStep(
    number: Int,
    text: String,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.Top,
    ) {
        Box(
            modifier = Modifier
                .size(24.dp)
                .background(
                    color = MaterialTheme.colorScheme.primaryContainer,
                    shape = CircleShape,
                ),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = number.toString(),
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = MaterialTheme.colorScheme.onPrimaryContainer,
            )
        }

        Spacer(modifier = Modifier.width(12.dp))

        Text(
            text = text,
            modifier = Modifier
                .weight(1f)
                .padding(top = 2.dp),
            style = MaterialTheme.typography.bodyMedium,
        )
    }
}

@Composable
private fun BridgeSafetyItem(
    title: String,
    description: String,
) {
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
        )

        Text(
            text = description,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun BridgeNotice(
    text: String,
    isWarning: Boolean = false,
) {
    val backgroundColor = if (isWarning) {
        MaterialTheme.colorScheme.errorContainer
    } else {
        MaterialTheme.colorScheme.surfaceVariant
    }

    val contentColor = if (isWarning) {
        MaterialTheme.colorScheme.onErrorContainer
    } else {
        MaterialTheme.colorScheme.onSurfaceVariant
    }

    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(10.dp),
        color = backgroundColor,
        contentColor = contentColor,
    ) {
        Text(
            text = text,
            modifier = Modifier.padding(12.dp),
            style = MaterialTheme.typography.bodySmall,
        )
    }
}

@Composable
private fun BridgeDivider() {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(1.dp)
            .background(MaterialTheme.colorScheme.outlineVariant),
    )
}

private enum class BridgeCapabilityAvailability(
    val label: String,
) {
    AVAILABLE("可用"),
    UNSUPPORTED("不支持"),
    DISCONNECTED("未连接"),
    UNKNOWN("未确认"),
}

private fun SystemBridgeStatus.isActuallyConnected(): Boolean {
    return mode != SystemBridgeMode.NONE &&
        mode.isSupportedByAndroidVersion() &&
        state == SystemBridgeState.CONNECTED
}

private fun SystemBridgeStatus.availabilityOf(
    capability: SystemBridgeCapability,
): BridgeCapabilityAvailability {
    return when {
        capability in unsupportedCapabilities -> {
            BridgeCapabilityAvailability.UNSUPPORTED
        }

        state == SystemBridgeState.UNSUPPORTED ||
            !mode.isSupportedByAndroidVersion() -> {
            BridgeCapabilityAvailability.UNSUPPORTED
        }

        !isActuallyConnected() -> {
            BridgeCapabilityAvailability.DISCONNECTED
        }

        capability in capabilities -> {
            BridgeCapabilityAvailability.AVAILABLE
        }

        else -> {
            BridgeCapabilityAvailability.UNKNOWN
        }
    }
}

private fun SystemBridgeStatus.availableCapabilityCount(): Int {
    return SystemBridgeCapability.entries.count { capability ->
        availabilityOf(capability) == BridgeCapabilityAvailability.AVAILABLE
    }
}

private fun SystemBridgeStatus.connectionDescription(): String {
    return when {
        mode == SystemBridgeMode.NONE -> {
            "尚未启用系统桥，不影响普通节点连接和远程会话。"
        }

        !mode.isSupportedByAndroidVersion() -> {
            "当前 Android 版本不支持所选接入方式。"
        }

        else -> {
            when (state) {
                SystemBridgeState.CONNECTED -> {
                    "系统桥已连接，实际可用能力请查看下方设备能力列表。"
                }

                SystemBridgeState.DISCONNECTED -> {
                    "系统桥尚未连接，请检查对应服务是否已启动并完成授权。"
                }

                SystemBridgeState.RECOVERING -> {
                    "正在尝试恢复连接，恢复完成前相关能力不可用。"
                }

                SystemBridgeState.NEEDS_REACTIVATION -> {
                    "连接恢复失败，需要重新激活系统桥。"
                }

                SystemBridgeState.UNSUPPORTED -> {
                    "当前设备或系统不支持该接入方式。"
                }

                SystemBridgeState.PERMISSION_DENIED -> {
                    "尚未取得所需权限，系统桥暂不可用。"
                }
            }
        }
    }
}

private fun SystemBridgeMode.displayName(): String {
    return when (this) {
        SystemBridgeMode.SHIZUKU -> "Shizuku"
        SystemBridgeMode.ADB_PC -> "电脑 ADB"
        SystemBridgeMode.ADB_WIRELESS -> "无线调试"
        SystemBridgeMode.NONE -> "不使用系统桥"
    }
}

private fun SystemBridgeMode.description(): String {
    return when (this) {
        SystemBridgeMode.SHIZUKU -> {
            "通过设备上的 Shizuku 服务接入，需要单独授权。"
        }

        SystemBridgeMode.ADB_PC -> {
            "通过可信电脑和 USB 调试激活系统桥。"
        }

        SystemBridgeMode.ADB_WIRELESS -> {
            "通过 Android 无线调试功能进行配对和激活。"
        }

        SystemBridgeMode.NONE -> {
            "仅使用普通应用权限，不启用系统级操作能力。"
        }
    }
}

private fun SystemBridgeMode.isSupportedByAndroidVersion(): Boolean {
    return when (this) {
        SystemBridgeMode.ADB_WIRELESS -> {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
        }

        else -> true
    }
}

private fun SystemBridgeState.displayName(): String {
    return when (this) {
        SystemBridgeState.CONNECTED -> "已连接"
        SystemBridgeState.DISCONNECTED -> "未连接"
        SystemBridgeState.RECOVERING -> "恢复中"
        SystemBridgeState.NEEDS_REACTIVATION -> "需重新激活"
        SystemBridgeState.UNSUPPORTED -> "不支持"
        SystemBridgeState.PERMISSION_DENIED -> "权限未授予"
    }
}

private fun SystemBridgeCapability.displayName(): String {
    return when (this) {
        SystemBridgeCapability.SHELL_EXEC -> "系统命令执行"
        SystemBridgeCapability.LIST_PROCESSES -> "进程列表"
        SystemBridgeCapability.FREEZE_APP -> "冻结应用"
        SystemBridgeCapability.UNFREEZE_APP -> "解冻应用"
        SystemBridgeCapability.INPUT_INJECT -> "输入操作"
        SystemBridgeCapability.UI_ACCESSIBILITY -> "界面信息读取"
        SystemBridgeCapability.SCREENSHOT -> "屏幕截图"
    }
}

private fun SystemBridgeCapability.description(): String {
    return when (this) {
        SystemBridgeCapability.SHELL_EXEC -> {
            "执行经过授权和安全检查的系统命令。"
        }

        SystemBridgeCapability.LIST_PROCESSES -> {
            "读取设备允许访问的进程信息。"
        }

        SystemBridgeCapability.FREEZE_APP -> {
            "在授权范围内暂停指定应用。"
        }

        SystemBridgeCapability.UNFREEZE_APP -> {
            "恢复已冻结应用的可用状态。"
        }

        SystemBridgeCapability.INPUT_INJECT -> {
            "执行获准的点击、滑动和输入操作。"
        }

        SystemBridgeCapability.UI_ACCESSIBILITY -> {
            "读取允许访问的界面控件信息。"
        }

        SystemBridgeCapability.SCREENSHOT -> {
            "在授权和系统限制范围内获取屏幕内容。"
        }
    }
}

private fun openDeveloperSettings(context: Context) {
    try {
        context.startActivity(
            Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )
    } catch (_: ActivityNotFoundException) {
        openSystemSettingsFallback(context)
    } catch (_: SecurityException) {
        openSystemSettingsFallback(context)
    }
}

private fun openSystemSettingsFallback(context: Context) {
    try {
        context.startActivity(
            Intent(Settings.ACTION_SETTINGS).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )

        Toast.makeText(
            context,
            "无法直接打开开发者选项，请在系统设置中手动查找。",
            Toast.LENGTH_LONG,
        ).show()
    } catch (_: ActivityNotFoundException) {
        Toast.makeText(
            context,
            "无法打开系统设置，请手动进入开发者选项。",
            Toast.LENGTH_LONG,
        ).show()
    } catch (_: SecurityException) {
        Toast.makeText(
            context,
            "系统限制了设置页面跳转，请手动进入开发者选项。",
            Toast.LENGTH_LONG,
        ).show()
    }
}