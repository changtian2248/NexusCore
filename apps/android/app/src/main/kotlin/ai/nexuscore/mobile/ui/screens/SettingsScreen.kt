package ai.nexuscore.mobile.ui.screens

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import ai.nexuscore.mobile.core.models.CliPermissionPreset
import ai.nexuscore.mobile.core.models.LocalComponentKind
import ai.nexuscore.mobile.core.models.LocalComponentRuntimeState
import ai.nexuscore.mobile.core.models.LocalDownloadPhase
import ai.nexuscore.mobile.core.models.LocalEngineStatus
import ai.nexuscore.mobile.core.models.LocalRuntimeState
import ai.nexuscore.mobile.core.models.NotificationPreferences
import ai.nexuscore.mobile.core.models.OverlayPermissionState
import ai.nexuscore.mobile.core.models.OverlayState
import ai.nexuscore.mobile.core.models.RuntimeMode
import ai.nexuscore.mobile.core.models.SystemBridgeMode
import ai.nexuscore.mobile.core.models.SystemBridgeState
import ai.nexuscore.mobile.core.models.SystemBridgeStatus
import ai.nexuscore.mobile.core.platform.VendorKeepAliveHelper
import ai.nexuscore.mobile.core.security.FinancialHardBan
import androidx.compose.material3.LinearProgressIndicator
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState
import java.util.Locale

@Composable
fun SettingsScreen(
    state: AppUiState,
    actions: AppActions,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current

    var systemPermissions by remember(context) {
        mutableStateOf(readSystemPermissions(context))
    }

    var notificationRequested by rememberSaveable {
        mutableStateOf(false)
    }

    var pendingRuntimeMode by rememberSaveable {
        mutableStateOf<RuntimeMode?>(null)
    }

    var showFinancialPackages by rememberSaveable {
        mutableStateOf(false)
    }

    val notificationLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) {
        notificationRequested = true
        systemPermissions = readSystemPermissions(context)
    }

    DisposableEffect(lifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                systemPermissions = readSystemPermissions(context)
            }
        }

        lifecycleOwner.lifecycle.addObserver(observer)

        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
        }
    }

    val notificationPreferences: NotificationPreferences = state.notifications
    val onDndChanged: (Boolean) -> Unit = actions::onToggleAppDnd
    val cliPermissionPreset: CliPermissionPreset = state.cliPermissionPreset
    val onCliPermissionChanged: (CliPermissionPreset) -> Unit = actions::onSetCliPermission

    val onAddBlocklistRule: (String) -> Unit = actions::onAddBlocklistPackage
    val onRemoveBlocklistRule: (String) -> Unit = actions::onRemoveBlocklistPackage

    LaunchedEffect(systemPermissions.notificationEnabled, state.notifications.osPermissionGranted) {
        if (state.notifications.osPermissionGranted != systemPermissions.notificationEnabled) {
            actions.onMarkNotificationPermission(systemPermissions.notificationEnabled)
        }
    }

    LaunchedEffect(systemPermissions.overlayGranted, state.overlayState.permission) {
        val desired = if (systemPermissions.overlayGranted) {
            OverlayPermissionState.GRANTED
        } else {
            OverlayPermissionState.DENIED
        }
        // 仅同步系统权限状态，不伪造悬浮窗 visible 状态。
        if (state.overlayState.permission != desired) {
            actions.onUpdateOverlayPermission(desired)
        }
    }

    val controlSession = state.activeControlSession
    val controlInProgress = controlSession != null &&
        !controlSession.status.isTerminal

    val selectedPeer = state.peers.firstOrNull {
        it.id == state.selectedNodeId
    }

    val financialPackages = remember {
        FinancialHardBan.HARD_BAN_PACKAGES.sorted()
    }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .imePadding(),
        contentPadding = PaddingValues(
            start = 16.dp,
            end = 16.dp,
            top = 16.dp,
            bottom = 32.dp,
        ),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item(key = "settings_header") {
            Column(
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = "设置",
                    style = MaterialTheme.typography.headlineMedium,
                    fontWeight = FontWeight.SemiBold,
                )

                SettingsDescription(
                    text = "管理运行方式、系统权限与手机操控安全策略。",
                )
            }
        }

        item(key = "device_identity") {
            SettingsSection(title = "本机信息") {
                SettingsValue(
                    label = "设备名称",
                    value = state.localDisplayName.ifBlank { "Android 节点" },
                )

                Column(
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = "节点 ID",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )

                    SelectionContainer {
                        Text(
                            text = state.localNodeId.ifBlank { "尚未生成" },
                            style = MaterialTheme.typography.bodyMedium,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                }

                HorizontalDivider()

                SettingsValue(
                    label = "设备型号",
                    value = deviceDisplayName(),
                )

                SettingsValue(
                    label = "系统版本",
                    value = "Android ${Build.VERSION.RELEASE}（API ${Build.VERSION.SDK_INT}）",
                )

                SettingsValue(
                    label = "当前节点",
                    value = selectedPeer?.displayName ?: "未选择",
                )

                HorizontalDivider()

                SettingsValue(
                    label = "凭据存储 / Credentials",
                    value = if (state.credentialMigration.backedByKeystore) {
                        "Android Keystore (AES-GCM)"
                    } else {
                        "Keystore 不可用 / Unavailable"
                    },
                    highlight = state.credentialMigration.backedByKeystore,
                )

                if (state.credentialMigration.migratedCount > 0 || !state.credentialMigration.legacyCleared) {
                    SettingsDescription(
                        text = "旧明文迁移：成功 ${state.credentialMigration.migratedCount} 条，" +
                            "失败 ${state.credentialMigration.failedCount} 条，" +
                            "旧存储已清除：${if (state.credentialMigration.legacyCleared) "是" else "否"}",
                    )
                }

                state.credentialMigration.errorMessage?.takeIf { it.isNotBlank() }?.let { err ->
                    SettingsNotice(text = err, warning = true)
                }
            }
        }

        item(key = "runtime_mode") {
            SettingsSection(title = "运行方式") {
                SettingsValue(
                    label = "当前模式",
                    value = runtimeModeLabel(state.runtimeMode),
                )

                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .selectableGroup(),
                ) {
                    SettingsRadioOption(
                        title = "连接电脑",
                        description = "使用已配对电脑上的运行环境。",
                        selected = state.runtimeMode == RuntimeMode.REMOTE_DESKTOP,
                        enabled = !controlInProgress,
                        onClick = {
                            if (state.runtimeMode != RuntimeMode.REMOTE_DESKTOP) {
                                pendingRuntimeMode = RuntimeMode.REMOTE_DESKTOP
                            }
                        },
                    )

                    SettingsRadioOption(
                        title = "连接服务器",
                        description = "通过远程服务器执行会话与任务。",
                        selected = state.runtimeMode == RuntimeMode.REMOTE_SERVER,
                        enabled = !controlInProgress,
                        onClick = {
                            if (state.runtimeMode != RuntimeMode.REMOTE_SERVER) {
                                pendingRuntimeMode = RuntimeMode.REMOTE_SERVER
                            }
                        },
                    )

                    SettingsRadioOption(
                        title = "本地运行（PRoot）/ Local PRoot",
                        description = "阶段 2 骨架：仅此模式按需下载系统包与核心（真机容器未验证）。",
                        selected = state.runtimeMode == RuntimeMode.LOCAL_PROOT,
                        enabled = !controlInProgress,
                        onClick = {
                            if (state.runtimeMode != RuntimeMode.LOCAL_PROOT) {
                                pendingRuntimeMode = RuntimeMode.LOCAL_PROOT
                            }
                        },
                    )
                }

                if (controlInProgress) {
                    SettingsNotice(
                        text = "当前有未结束的手机操控任务，请先结束任务再切换运行方式。",
                        warning = true,
                    )
                }

                SettingsNotice(
                    text = "连接电脑或服务器时，不会下载 PRoot 系统包或本地核心。",
                )
            }
        }

        item(key = "cli_permissions") {
            CliPermissionSection(
                currentPreset = cliPermissionPreset,
                onPresetChanged = onCliPermissionChanged,
            )
        }

        item(key = "notifications") {
            SettingsSection(title = "通知与免打扰") {
                SettingsValue(
                    label = "系统通知",
                    value = if (systemPermissions.notificationEnabled) {
                        "已开启"
                    } else {
                        "未开启"
                    },
                    highlight = systemPermissions.notificationEnabled,
                )

                SettingsDescription(
                    text = "用于接收节点连接、任务进度和待处理事项提醒。",
                )

                if (
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                    !systemPermissions.notificationPermissionGranted &&
                    !notificationRequested
                ) {
                    Button(
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            notificationLauncher.launch(
                                Manifest.permission.POST_NOTIFICATIONS,
                            )
                        },
                    ) {
                        Text("申请通知权限")
                    }
                }

                OutlinedButton(
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        openNotificationSettings(context)
                    },
                ) {
                    Text("打开系统通知设置")
                }

                HorizontalDivider()

                NotificationDndSetting(
                    preferences = notificationPreferences,
                    onDndChanged = onDndChanged,
                )
            }
        }

        item(key = "overlay_permission") {
            OverlayPermissionSection(
                overlayState = state.overlayState,
                systemPermissionGranted = systemPermissions.overlayGranted,
                onOpenSettings = {
                    openOverlaySettings(context)
                },
            )
        }

        item(key = "background_settings") {
            BackgroundSettingsSection(
                ignoringBatteryOptimizations =
                    systemPermissions.ignoringBatteryOptimizations,
                onOpenAppSettings = {
                    openAppDetails(context)
                },
                onOpenBatterySettings = {
                    openBatterySettings(context)
                },
            )
        }

        item(key = "bridge_status") {
            BridgeSummarySection(
                status = state.bridgeStatus,
            )
        }

        item(key = "control_security") {
            SettingsSection(title = "手机操控安全") {
                SettingsDescription(
                    text = "节点配对、工作区权限和系统桥授权，都不能替代手机操控的任务级授权。",
                )

                SettingsNotice(
                    text = "每个操控任务都需要在手机上确认。发送聊天消息、发布内容等对外动作还需要单独确认。",
                )

                SettingsValue(
                    label = "任务级授权",
                    value = "每次确认",
                )

                SettingsValue(
                    label = "对外发送",
                    value = "单独确认",
                )

                SettingsValue(
                    label = "金融与支付应用",
                    value = "强制禁止",
                )

                SettingsDescription(
                    text = "操控期间可通过悬浮窗上的“×”立即停止。关闭通知或开启免打扰不会关闭安全确认与停止悬浮窗。",
                )
            }
        }

        item(key = "user_blocklist") {
            UserBlocklistSection(
                rules = state.userBlocklist.sorted(),
                onAddRule = onAddBlocklistRule,
                onRemoveRule = onRemoveBlocklistRule,
            )
        }

        item(key = "financial_hard_ban") {
            SettingsSection(title = "金融与支付硬禁清单") {
                SettingsNotice(
                    text = "以下应用禁止通过手机操控访问。此规则由本地执行桥强制执行，不可关闭或添加例外。",
                    warning = true,
                )

                SettingsDescription(
                    text = "除明确列出的包名外，系统还会检查应用类别、名称及支付、钱包、收银台等敏感页面。",
                )

                SettingsValue(
                    label = "内置包名规则",
                    value = "${financialPackages.size} 条",
                )

                TextButton(
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        showFinancialPackages = !showFinancialPackages
                    },
                ) {
                    Text(
                        if (showFinancialPackages) {
                            "收起只读清单"
                        } else {
                            "查看只读清单"
                        },
                    )
                }

                if (showFinancialPackages) {
                    HorizontalDivider()

                    SelectionContainer {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            financialPackages.forEach { packageName ->
                                Text(
                                    text = packageName,
                                    style = MaterialTheme.typography.bodySmall,
                                    fontFamily = FontFamily.Monospace,
                                )
                            }
                        }
                    }
                }
            }
        }

        item(key = "local_runtime") {
            LocalRuntimeSection(
                runtimeMode = state.runtimeMode,
                runtimeState = state.localRuntimeState,
                onSaveManifestUrl = actions::onSetLocalManifestUrl,
                onCheckUpdates = actions::onCheckLocalRuntimeUpdates,
                onDownloadComponent = actions::onDownloadLocalComponent,
                onSkipUpdate = actions::onSkipLocalComponentUpdate,
                onCancelDownload = actions::onCancelLocalDownload,
                onSetAutoStart = actions::onSetLocalAutoStart,
                onStartEngine = actions::onStartLocalEngine,
                onStopEngine = actions::onStopLocalEngine,
                onRefreshProbe = actions::onRefreshLocalProbe,
            )
        }

        item(key = "settings_footer") {
            Text(
                text = "系统权限以设备实际授权结果为准。",
                modifier = Modifier.padding(vertical = 4.dp),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }

    pendingRuntimeMode?.let { targetMode ->
        AlertDialog(
            onDismissRequest = {
                pendingRuntimeMode = null
            },
            title = {
                Text("切换运行方式")
            },
            text = {
                Column(
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        text = "确定切换为“${runtimeModeLabel(targetMode)}”吗？",
                    )

                    SettingsDescription(
                        text = "切换后请在节点页面选择需要连接的设备。远程模式不会下载本地系统包。",
                    )

                    if (controlInProgress) {
                        Text(
                            text = "手机操控任务尚未结束，暂时不能切换。",
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = !controlInProgress,
                    onClick = {
                        if (!controlInProgress) {
                            pendingRuntimeMode = null
                            actions.onSelectRuntimeMode(targetMode)
                        }
                    },
                ) {
                    Text("确认切换")
                }
            },
            dismissButton = {
                TextButton(
                    onClick = {
                        pendingRuntimeMode = null
                    },
                ) {
                    Text("取消")
                }
            },
        )
    }
}

@Composable
private fun CliPermissionSection(
    currentPreset: CliPermissionPreset?,
    onPresetChanged: ((CliPermissionPreset) -> Unit)?,
) {
    var pendingPreset by rememberSaveable {
        mutableStateOf<CliPermissionPreset?>(null)
    }

    var expanded by rememberSaveable {
        mutableStateOf(false)
    }

    SettingsSection(title = "命令行权限") {
        SettingsValue(
            label = "当前权限",
            value = currentPreset?.label ?: "尚未同步",
        )

        SettingsDescription(
            text = "控制命令行工具访问工作区和执行操作时的确认方式，不影响手机操控授权。",
        )

        if (currentPreset == null || onPresetChanged == null) {
            SettingsDescription(
                text = "当前版本尚未接入权限预设设置。",
            )
        }

        TextButton(
            modifier = Modifier.fillMaxWidth(),
            onClick = {
                expanded = !expanded
            },
        ) {
            Text(if (expanded) "收起权限说明" else "查看权限档位")
        }

        if (expanded) {
            HorizontalDivider()

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .selectableGroup(),
            ) {
                CliPermissionPreset.entries.forEach { preset ->
                    SettingsRadioOption(
                        title = preset.label,
                        description = cliPresetDescription(preset),
                        selected = currentPreset == preset,
                        enabled = currentPreset != null &&
                            onPresetChanged != null,
                        onClick = {
                            if (preset != currentPreset) {
                                if (preset == CliPermissionPreset.FULL_ACCESS) {
                                    pendingPreset = preset
                                } else {
                                    onPresetChanged?.invoke(preset)
                                }
                            }
                        },
                    )
                }
            }
        }

        SettingsNotice(
            text = "即使选择完全放行，也不能跳过手机操控授权、对外发送确认或金融硬禁。",
        )
    }

    pendingPreset?.let { preset ->
        AlertDialog(
            onDismissRequest = {
                pendingPreset = null
            },
            title = {
                Text("选择完全放行？")
            },
            text = {
                Text(
                    "该档位会减少命令行操作的确认步骤，可能带来文件修改或命令执行风险。请仅在可信工作环境中使用。",
                )
            },
            confirmButton = {
                TextButton(
                    enabled = onPresetChanged != null,
                    onClick = {
                        pendingPreset = null
                        onPresetChanged?.invoke(preset)
                    },
                ) {
                    Text(
                        text = "确认更改",
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            },
            dismissButton = {
                TextButton(
                    onClick = {
                        pendingPreset = null
                    },
                ) {
                    Text("取消")
                }
            },
        )
    }
}

@Composable
private fun NotificationDndSetting(
    preferences: NotificationPreferences?,
    onDndChanged: ((Boolean) -> Unit)?,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = "应用内免打扰",
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = FontWeight.Medium,
            )

            SettingsDescription(
                text = when {
                    preferences == null -> "当前设置尚未同步"
                    preferences.appDndEnabled -> "减少普通通知提示"
                    else -> "正常显示普通通知"
                },
            )
        }

        Switch(
            checked = preferences?.appDndEnabled == true,
            enabled = preferences != null && onDndChanged != null,
            onCheckedChange = { enabled ->
                if (preferences != null) {
                    onDndChanged?.invoke(enabled)
                }
            },
        )
    }

    SettingsNotice(
        text = preferences?.dndNote
            ?: "免打扰仅调整普通通知的提示方式，不会跳过安全授权、关闭悬浮窗或解除金融硬禁。",
    )
}

@Composable
private fun OverlayPermissionSection(
    overlayState: OverlayState,
    systemPermissionGranted: Boolean,
    onOpenSettings: () -> Unit,
) {
    val permissionSynchronized =
        overlayState.permission == OverlayPermissionState.GRANTED

    val reportedStopButtonVisible = overlayState.visible &&
        overlayState.showingStopButton &&
        overlayState.activeSessionId != null

    SettingsSection(title = "停止悬浮窗") {
        SettingsDescription(
            text = "手机操控期间需要持续显示可拖动的停止按钮，以便随时终止当前任务。",
        )

        SettingsValue(
            label = "系统悬浮窗权限",
            value = if (systemPermissionGranted) {
                "已授予"
            } else {
                "未授予"
            },
            highlight = systemPermissionGranted,
        )

        SettingsValue(
            label = "应用权限状态",
            value = when (overlayState.permission) {
                OverlayPermissionState.GRANTED -> "已授权"
                OverlayPermissionState.DENIED -> "未授权"
                OverlayPermissionState.UNKNOWN -> "尚未同步"
            },
        )

        SettingsValue(
            label = "停止按钮状态",
            value = when {
                !systemPermissionGranted -> "不可用"
                !permissionSynchronized -> "等待权限同步"
                reportedStopButtonVisible -> "核心报告已显示"
                else -> "未显示"
            },
        )

        when {
            !systemPermissionGranted -> {
                SettingsNotice(
                    text = "尚未授予悬浮窗权限，不能批准手机操控任务。",
                    warning = true,
                )
            }

            !permissionSynchronized -> {
                SettingsNotice(
                    text = "系统已授权，但应用尚未完成权限同步。当前不能据此批准手机操控。",
                    warning = true,
                )
            }

            !reportedStopButtonVisible -> {
                SettingsNotice(
                    text = "当前未显示停止悬浮窗。只有实际显示带“×”的停止按钮后，才能开始手机操控。",
                )
            }

            else -> {
                SettingsNotice(
                    text = "请确认屏幕上实际可见停止按钮。点击“×”可立即终止手机操控。",
                )
            }
        }

        overlayState.reason
            ?.takeIf { it.isNotBlank() }
            ?.let { reason ->
                SettingsDescription(text = reason)
            }

        OutlinedButton(
            modifier = Modifier.fillMaxWidth(),
            onClick = onOpenSettings,
        ) {
            Text(
                if (systemPermissionGranted) {
                    "管理悬浮窗权限"
                } else {
                    "前往授予悬浮窗权限"
                },
            )
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            SettingsDescription(
                text = "如果系统打开应用列表，请找到本应用并检查“显示在其他应用上层”权限。",
            )
        }
    }
}

@Composable
private fun BackgroundSettingsSection(
    ignoringBatteryOptimizations: Boolean?,
    onOpenAppSettings: () -> Unit,
    onOpenBatterySettings: () -> Unit,
) {
    val context = LocalContext.current

    val appName = remember(context) {
        runCatching {
            context.applicationInfo
                .loadLabel(context.packageManager)
                .toString()
        }.getOrDefault("本应用")
    }

    val guide = remember {
        VendorKeepAliveHelper.buildGuide()
    }

    var launchFeedback by rememberSaveable {
        mutableStateOf<String?>(null)
    }

    var expanded by rememberSaveable {
        mutableStateOf(false)
    }

    SettingsSection(title = "后台运行与省电策略 / Background & Power") {
        SettingsValue(
            label = "设备品牌 / Brand",
            value = Build.BRAND
                .orEmpty()
                .ifBlank { Build.MANUFACTURER.orEmpty() }
                .ifBlank { "未知" },
        )

        SettingsValue(
            label = "厂商适配 / Vendor Guide",
            value = guide.titleZh,
        )

        SettingsValue(
            label = "电池优化 / Battery",
            value = when (ignoringBatteryOptimizations) {
                true -> "已排除优化 / Unrestricted"
                false -> "受系统优化管理 / Restricted"
                null -> "无法读取 / Unknown"
            },
        )

        SettingsDescription(
            text = "系统省电策略可能导致后台连接中断或本地引擎被回收；绝不伪造系统包名绕过管理。 / OEM power rules may kill background work; we never spoof system package names.",
        )

        Button(
            modifier = Modifier.fillMaxWidth(),
            onClick = {
                val outcome = VendorKeepAliveHelper.launchBestSettings(context, guide, preferVendorIntent = true)
                launchFeedback = when {
                    outcome.opened && outcome.usedVendorIntent ->
                        "已尝试打开：${outcome.targetLabelZh} / Opened: ${outcome.targetLabelEn}"
                    outcome.opened && outcome.usedFallback ->
                        "厂商页面无法直达，已回退打开：${outcome.targetLabelZh}，请结合下方手动步骤设置。 / Vendor page unavailable; opened fallback settings. Follow manual steps below."
                    else ->
                        "未能自动打开系统设置，请按下方手动步骤操作。 / Could not open settings automatically; follow manual steps below."
                }
                if (outcome.manualStepsRequired) {
                    expanded = true
                }
            },
        ) {
            Text("尝试打开厂商后台设置 / Open Vendor Settings")
        }

        launchFeedback?.let { msg ->
            SettingsNotice(text = msg)
        }

        OutlinedButton(
            modifier = Modifier.fillMaxWidth(),
            onClick = {
                expanded = !expanded
            },
        ) {
            Text(if (expanded) "收起手动指引 / Hide Manual Steps" else "查看手动步骤（中英）/ View Manual Steps")
        }

        if (expanded) {
            HorizontalDivider()

            Text(
                text = "${guide.titleZh} · ${guide.titleEn}",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.Medium,
            )

            SettingsDescription(
                text = "请在系统设置中找到“$appName”（包名：${context.packageName}）。不同系统版本菜单名称可能略有差异。",
            )

            guide.stepsZh.forEachIndexed { index, stepZh ->
                val stepEn = guide.stepsEn.getOrNull(index).orEmpty()
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    Text(
                        text = "${index + 1}.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.primary,
                        fontWeight = FontWeight.SemiBold,
                    )

                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = stepZh,
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        if (stepEn.isNotBlank()) {
                            Text(
                                text = stepEn,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                SettingsDescription(
                    text = "Android 13 及以上版本还需要单独检查通知权限。 / Android 13+ also requires notification permission.",
                )
            }

            SettingsNotice(
                text = "允许后台运行可能增加耗电量；系统仍可能因内存或省电策略结束后台进程。",
            )
        }

        OutlinedButton(
            modifier = Modifier.fillMaxWidth(),
            onClick = onOpenAppSettings,
        ) {
            Text("打开应用详情 / App Info")
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            OutlinedButton(
                modifier = Modifier.fillMaxWidth(),
                onClick = onOpenBatterySettings,
            ) {
                Text("打开电池优化设置 / Battery Settings")
            }
        }
    }
}

@Composable
private fun BridgeSummarySection(
    status: SystemBridgeStatus,
) {
    val connected = status.state == SystemBridgeState.CONNECTED &&
        status.mode != SystemBridgeMode.NONE

    SettingsSection(title = "系统桥") {
        SettingsValue(
            label = "接入方式",
            value = when (status.mode) {
                SystemBridgeMode.NONE -> "未选择"
                SystemBridgeMode.SHIZUKU -> "Shizuku"
                SystemBridgeMode.ADB_PC -> "电脑 ADB"
                SystemBridgeMode.ADB_WIRELESS -> "无线调试"
            },
        )

        SettingsValue(
            label = "连接状态",
            value = when (status.state) {
                SystemBridgeState.CONNECTED -> {
                    if (connected) "已连接" else "连接状态异常"
                }

                SystemBridgeState.DISCONNECTED -> "未连接"
                SystemBridgeState.RECOVERING -> "正在恢复"
                SystemBridgeState.NEEDS_REACTIVATION -> "需要重新激活"
                SystemBridgeState.UNSUPPORTED -> "设备不支持"
                SystemBridgeState.PERMISSION_DENIED -> "未获得授权"
            },
            highlight = connected,
        )

        val availableCapabilities = if (connected) {
            status.capabilities - status.unsupportedCapabilities
        } else {
            emptySet()
        }

        SettingsValue(
            label = "当前可用能力",
            value = "${availableCapabilities.size} 项",
        )

        if (status.autoRecoverAttempt > 0) {
            SettingsValue(
                label = "恢复尝试",
                value = "${status.autoRecoverAttempt} 次",
            )
        }

        status.errorReason
            ?.takeIf { it.isNotBlank() }
            ?.let { reason ->
                SettingsDescription(text = reason)
            }

        SettingsNotice(
            text = if (connected) {
                "系统桥只提供已支持的能力，不能替代手机操控任务授权。"
            } else {
                "系统桥尚不可用，依赖 Shizuku 或 ADB 的操作无法执行。请在桥状态页面检查接入情况。"
            },
        )

        // TODO: 如导航层提供桥状态页面跳转回调，可在此增加入口。
    }
}

@Composable
private fun UserBlocklistSection(
    rules: List<String>,
    onAddRule: ((String) -> Unit)?,
    onRemoveRule: ((String) -> Unit)?,
) {
    val focusManager = LocalFocusManager.current

    var input by rememberSaveable {
        mutableStateOf("")
    }

    var pendingRemoval by rememberSaveable {
        mutableStateOf<String?>(null)
    }

    var expanded by rememberSaveable {
        mutableStateOf(false)
    }

    val normalizedInput = input.trim().lowercase(Locale.ROOT)

    val validationError = when {
        normalizedInput.isEmpty() -> null
        normalizedInput.length > 255 -> "包名过长"
        !PACKAGE_RULE_REGEX.matches(normalizedInput) ->
            "请输入有效包名，通配符只能使用末尾的 .*"

        rules.any { it.equals(normalizedInput, ignoreCase = true) } ->
            "该规则已经存在"

        else -> null
    }

    val canAdd = onAddRule != null &&
        normalizedInput.isNotEmpty() &&
        validationError == null

    fun submitRule() {
        if (canAdd) {
            onAddRule?.invoke(normalizedInput)
            input = ""
            expanded = true
            focusManager.clearFocus()
        }
    }

    SettingsSection(title = "禁止 AI 操作的应用") {
        SettingsDescription(
            text = "自定义禁止操作的应用包名。支持完整包名以及以 .* 结尾的包名前缀规则。",
        )

        SettingsValue(
            label = "自定义规则",
            value = "${rules.size} 条",
        )

        if (onAddRule != null) {
            OutlinedTextField(
                value = input,
                onValueChange = {
                    input = it
                },
                modifier = Modifier.fillMaxWidth(),
                label = {
                    Text("应用包名")
                },
                placeholder = {
                    Text("例如 com.example.app")
                },
                singleLine = true,
                isError = validationError != null,
                supportingText = {
                    Text(
                        validationError
                            ?: "例如 com.example.* 可匹配该包名及其子包。",
                    )
                },
                keyboardOptions = KeyboardOptions(
                    capitalization = KeyboardCapitalization.None,
                    imeAction = ImeAction.Done,
                ),
                keyboardActions = KeyboardActions(
                    onDone = {
                        submitRule()
                    },
                ),
            )

            Button(
                modifier = Modifier.fillMaxWidth(),
                enabled = canAdd,
                onClick = {
                    submitRule()
                },
            ) {
                Text("添加禁用规则")
            }
        }

        if (onAddRule == null && onRemoveRule == null) {
            SettingsDescription(
                text = "当前版本仅展示已同步的禁用规则，编辑功能尚未接入。",
            )
        }

        if (rules.isEmpty()) {
            SettingsDescription(
                text = "暂无自定义禁用规则。",
            )
        } else {
            val visibleRules = if (expanded) rules else rules.take(5)

            visibleRules.forEach { rule ->
                HorizontalDivider()

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    SelectionContainer(
                        modifier = Modifier.weight(1f),
                    ) {
                        Text(
                            text = rule,
                            style = MaterialTheme.typography.bodyMedium,
                            fontFamily = FontFamily.Monospace,
                        )
                    }

                    if (
                        onRemoveRule != null &&
                        rule.lowercase(Locale.ROOT) !in FinancialHardBan.HARD_BAN_PACKAGES
                    ) {
                        TextButton(
                            onClick = {
                                pendingRemoval = rule
                            },
                        ) {
                            Text("移除")
                        }
                    }
                }
            }

            if (rules.size > 5) {
                TextButton(
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        expanded = !expanded
                    },
                ) {
                    Text(
                        if (expanded) "收起规则" else "查看全部 ${rules.size} 条规则",
                    )
                }
            }
        }

        SettingsNotice(
            text = "自定义禁用名单与金融硬禁相互独立。移除自定义规则不会解除金融与支付类应用的强制禁止。",
        )
    }

    pendingRemoval?.let { rule ->
        AlertDialog(
            onDismissRequest = {
                pendingRemoval = null
            },
            title = {
                Text("移除自定义规则？")
            },
            text = {
                Column(
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        text = rule,
                        fontFamily = FontFamily.Monospace,
                    )

                    Text("移除后，该规则将不再限制手机操控。其他安全规则仍然生效。")
                }
            },
            confirmButton = {
                TextButton(
                    enabled = onRemoveRule != null &&
                        rule in rules &&
                        rule.lowercase(Locale.ROOT) !in FinancialHardBan.HARD_BAN_PACKAGES,
                    onClick = {
                        pendingRemoval = null
                        onRemoveRule?.invoke(rule)
                    },
                ) {
                    Text(
                        text = "确认移除",
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            },
            dismissButton = {
                TextButton(
                    onClick = {
                        pendingRemoval = null
                    },
                ) {
                    Text("取消")
                }
            },
        )
    }
}

@Composable
private fun LocalRuntimeSection(
    runtimeMode: RuntimeMode,
    runtimeState: LocalRuntimeState,
    onSaveManifestUrl: (String) -> Unit,
    onCheckUpdates: () -> Unit,
    onDownloadComponent: (LocalComponentKind) -> Unit,
    onSkipUpdate: (LocalComponentKind) -> Unit,
    onCancelDownload: () -> Unit,
    onSetAutoStart: (Boolean) -> Unit,
    onStartEngine: () -> Unit,
    onStopEngine: () -> Unit,
    onRefreshProbe: () -> Unit,
) {
    val isLocalMode = runtimeMode == RuntimeMode.LOCAL_PROOT
    var manifestInput by rememberSaveable(runtimeState.manifestUrl) {
        mutableStateOf(runtimeState.manifestUrl)
    }

    SettingsSection(title = "本地运行环境（PRoot）/ Local PRoot Runtime") {
        SettingsValue(
            label = "当前模式 / Mode",
            value = runtimeModeLabel(runtimeMode),
        )

        SettingsValue(
            label = "引擎状态 / Engine",
            value = when (runtimeState.engineStatus) {
                LocalEngineStatus.NOT_INSTALLED -> "未安装 / Not installed"
                LocalEngineStatus.ENGINE_UNAVAILABLE -> "缺失 proot 或未解包 / Unavailable"
                LocalEngineStatus.STOPPED -> "已停止 / Stopped"
                LocalEngineStatus.STARTING -> "启动中 / Starting"
                LocalEngineStatus.RUNNING -> "运行中 / Running"
                LocalEngineStatus.STOPPING -> "停止中 / Stopping"
                LocalEngineStatus.FAILED -> "启动失败 / Failed"
            },
        )

        SettingsValue(
            label = "proot 二进制 / Binary",
            value = when {
                runtimeState.probeReport.prootBinaryDetected && runtimeState.probeReport.prootElfValid && runtimeState.probeReport.prootExecutable ->
                    "可用 ELF / Ready"
                runtimeState.probeReport.prootBinaryDetected ->
                    "异常（ELF=${runtimeState.probeReport.prootElfValid}, +x=${runtimeState.probeReport.prootExecutable}）"
                else -> "未检测到（未验证）/ Missing"
            },
        )

        SettingsValue(
            label = "ABI / 解包",
            value = "${runtimeState.probeReport.supportedAbis.joinToString("/").ifEmpty { "unknown" }} · rootfs=${if (runtimeState.probeReport.rootfsExtracted) "已解包" else "未解包"}",
        )

        runtimeState.enginePid?.let { pid ->
            SettingsValue(label = "进程 PID", value = pid.toString())
        }

        runtimeState.engineMessage?.takeIf { it.isNotBlank() }?.let { msg ->
            SettingsDescription(text = msg)
        }

        runtimeState.probeReport.wxExecRestrictionNoteZh.takeIf { it.isNotBlank() }?.let { note ->
            SettingsDescription(text = note)
        }

        SettingsNotice(
            text = runtimeState.unverifiedNotice,
            warning = !runtimeState.probeReport.readyToLaunch,
        )

        if (!isLocalMode) {
            SettingsNotice(
                text = "当前为远程/未选模式：绝不检查更新或下载任何 PRoot 系统包与核心。 / Remote mode: PRoot downloads are strictly disabled.",
            )
            return@SettingsSection
        }

        HorizontalDivider()

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "随应用启动本地引擎 / Auto-start on launch",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                )
                SettingsDescription(text = "默认开启；可随时关闭。 / Enabled by default; configurable.")
            }
            Switch(
                checked = runtimeState.autoStartOnLaunch,
                onCheckedChange = onSetAutoStart,
            )
        }

        OutlinedTextField(
            value = manifestInput,
            onValueChange = { manifestInput = it },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            label = { Text("组件清单 URL / Manifest URL") },
            placeholder = { Text("https://your-mirror.example/manifest.json") },
        )

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OutlinedButton(
                onClick = { onSaveManifestUrl(manifestInput) },
                modifier = Modifier.weight(1f),
            ) {
                Text("保存地址 / Save")
            }
            Button(
                onClick = {
                    onSaveManifestUrl(manifestInput)
                    onCheckUpdates()
                },
                enabled = !runtimeState.checkingUpdates,
                modifier = Modifier.weight(1f),
            ) {
                Text(if (runtimeState.checkingUpdates) "检查中…" else "检查更新 / Check")
            }
        }

        runtimeState.manifestWarning?.takeIf { it.isNotBlank() }?.let { warn ->
            SettingsNotice(text = warn, warning = true)
        }

        runtimeState.lastCheckError?.takeIf { it.isNotBlank() }?.let { err ->
            SettingsNotice(text = err, warning = true)
        }

        HorizontalDivider()

        LocalComponentCard(
            comp = runtimeState.rootfs,
            onDownload = { onDownloadComponent(LocalComponentKind.ROOTFS) },
            onSkip = { onSkipUpdate(LocalComponentKind.ROOTFS) },
            onCancel = onCancelDownload,
        )

        LocalComponentCard(
            comp = runtimeState.core,
            onDownload = { onDownloadComponent(LocalComponentKind.CORE) },
            onSkip = { onSkipUpdate(LocalComponentKind.CORE) },
            onCancel = onCancelDownload,
        )

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Button(
                onClick = onStartEngine,
                modifier = Modifier.weight(1f),
            ) {
                Text("启动 / Start")
            }
            OutlinedButton(
                onClick = onStopEngine,
                modifier = Modifier.weight(1f),
            ) {
                Text("停止 / Stop")
            }
            OutlinedButton(
                onClick = onRefreshProbe,
                modifier = Modifier.weight(1f),
            ) {
                Text("重探 / Probe")
            }
        }

        if (runtimeState.engineLogs.isNotEmpty()) {
            SelectionContainer {
                Text(
                    text = runtimeState.engineLogs.takeLast(6).joinToString("\n"),
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun LocalComponentCard(
    comp: LocalComponentRuntimeState,
    onDownload: () -> Unit,
    onSkip: () -> Unit,
    onCancel: () -> Unit,
) {
    val active = comp.downloadPhase == LocalDownloadPhase.DOWNLOADING ||
        comp.downloadPhase == LocalDownloadPhase.VERIFYING ||
        comp.downloadPhase == LocalDownloadPhase.EXTRACTING

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        SettingsValue(
            label = "${comp.kind.labelZh} / ${comp.kind.labelEn}",
            value = "已装：${comp.installedVersion ?: "未安装"}",
        )
        comp.backupVersion?.takeIf { it.isNotBlank() }?.let { bak ->
            SettingsDescription(text = "可回退备份版本 / Backup version: $bak")
        }
        if (comp.availableVersion != null) {
            SettingsDescription(
                text = "远端版本：${comp.availableVersion}" +
                    when {
                        comp.updateAvailable -> "（有更新，等待你决定 / Update available）"
                        comp.skippedVersion == comp.availableVersion -> "（已跳过 / Skipped）"
                        else -> "（已最新 / Up to date）"
                    },
            )
        }
        comp.availableReleaseNotes?.takeIf { it.isNotBlank() }?.let { notes ->
            SettingsDescription(text = notes)
        }
        if (active) {
            LinearProgressIndicator(
                progress = { comp.progressPercent / 100f },
                modifier = Modifier.fillMaxWidth(),
            )
            val stage = when (comp.downloadPhase) {
                LocalDownloadPhase.VERIFYING -> "SHA-256 校验中… / Verifying"
                LocalDownloadPhase.EXTRACTING -> "安全解包中… / Extracting"
                else -> "下载中 / Downloading"
            }
            SettingsDescription(
                text = "$stage ${comp.progressPercent}% (${comp.downloadedBytes}/${comp.totalBytes} B)",
            )
        }
        comp.lastError?.takeIf { it.isNotBlank() }?.let { err ->
            SettingsNotice(text = err, warning = true)
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (active) {
                OutlinedButton(
                    onClick = onCancel,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("取消下载（保留断点）/ Cancel")
                }
            } else {
                Button(
                    onClick = onDownload,
                    enabled = comp.availableVersion != null && (comp.updateAvailable || comp.installedVersion == null || comp.hasPartialResumeFile),
                    modifier = Modifier.weight(1f),
                ) {
                    Text(
                        when {
                            comp.hasPartialResumeFile -> "恢复下载 / Resume"
                            comp.installedVersion != null && comp.updateAvailable -> "更新组件 / Update"
                            else -> "下载并校验安装 / Download"
                        },
                    )
                }
                if (comp.updateAvailable && comp.installedVersion != null) {
                    OutlinedButton(onClick = onSkip) {
                        Text("跳过 / Skip")
                    }
                }
            }
        }
    }
}

@Composable
private fun SettingsSection(
    title: String,
    content: @Composable ColumnScope.() -> Unit,
) {
    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.outlinedCardColors(
            containerColor = MaterialTheme.colorScheme.surface,
        ),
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
private fun SettingsValue(
    label: String,
    value: String,
    highlight: Boolean = false,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            modifier = Modifier.widthIn(max = 128.dp),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        Text(
            text = value,
            modifier = Modifier.weight(1f),
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
            textAlign = androidx.compose.ui.text.style.TextAlign.End,
            color = if (highlight) {
                MaterialTheme.colorScheme.primary
            } else {
                MaterialTheme.colorScheme.onSurface
            },
        )
    }
}

@Composable
private fun SettingsDescription(
    text: String,
) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
private fun SettingsNotice(
    text: String,
    warning: Boolean = false,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        color = if (warning) {
            MaterialTheme.colorScheme.errorContainer
        } else {
            MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.65f)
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
private fun SettingsRadioOption(
    title: String,
    description: String,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .selectable(
                selected = selected,
                enabled = enabled,
                role = Role.RadioButton,
                onClick = onClick,
            )
            .padding(vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        RadioButton(
            selected = selected,
            enabled = enabled,
            onClick = null,
            modifier = Modifier.size(24.dp),
        )

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = if (selected) {
                    FontWeight.SemiBold
                } else {
                    FontWeight.Normal
                },
                color = when {
                    selected -> MaterialTheme.colorScheme.primary
                    enabled -> MaterialTheme.colorScheme.onSurface
                    else -> MaterialTheme.colorScheme.onSurfaceVariant
                },
            )

            Text(
                text = description,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

private data class SystemPermissions(
    val notificationEnabled: Boolean,
    val notificationPermissionGranted: Boolean,
    val overlayGranted: Boolean,
    val ignoringBatteryOptimizations: Boolean?,
)

private fun readSystemPermissions(
    context: Context,
): SystemPermissions {
    val notificationPermissionGranted =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }

    val notificationEnabled = notificationPermissionGranted &&
        runCatching {
            NotificationManagerCompat.from(context).areNotificationsEnabled()
        }.getOrDefault(false)

    val overlayGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        runCatching {
            Settings.canDrawOverlays(context)
        }.getOrDefault(false)
    } else {
        ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.SYSTEM_ALERT_WINDOW,
        ) == PackageManager.PERMISSION_GRANTED
    }

    val ignoringBatteryOptimizations =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            runCatching {
                val powerManager = context.getSystemService(
                    Context.POWER_SERVICE,
                ) as PowerManager

                powerManager.isIgnoringBatteryOptimizations(
                    context.packageName,
                )
            }.getOrNull()
        } else {
            null
        }

    return SystemPermissions(
        notificationEnabled = notificationEnabled,
        notificationPermissionGranted = notificationPermissionGranted,
        overlayGranted = overlayGranted,
        ignoringBatteryOptimizations = ignoringBatteryOptimizations,
    )
}

private fun openNotificationSettings(
    context: Context,
) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
        }

        if (launchSystemSettings(context, intent)) {
            return
        }
    }

    openAppDetails(context)
}

private fun openOverlaySettings(
    context: Context,
) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        val appIntent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.fromParts("package", context.packageName, null),
        )

        if (launchSystemSettings(context, appIntent)) {
            return
        }

        val generalIntent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
        )

        if (launchSystemSettings(context, generalIntent)) {
            return
        }
    }

    openAppDetails(context)
}

private fun openBatterySettings(
    context: Context,
) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        val intent = Intent(
            Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS,
        )

        if (launchSystemSettings(context, intent)) {
            return
        }
    }

    openAppDetails(context)
}

private fun openAppDetails(
    context: Context,
) {
    val intent = Intent(
        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
        Uri.fromParts("package", context.packageName, null),
    )

    if (!launchSystemSettings(context, intent)) {
        Toast.makeText(
            context,
            "无法打开系统设置，请手动前往应用管理查看。",
            Toast.LENGTH_LONG,
        ).show()
    }
}

private fun launchSystemSettings(
    context: Context,
    intent: Intent,
): Boolean {
    return runCatching {
        context.startActivity(
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        true
    }.getOrDefault(false)
}

private fun deviceDisplayName(): String {
    val manufacturer = Build.MANUFACTURER.orEmpty().trim()
    val model = Build.MODEL.orEmpty().trim()

    return when {
        manufacturer.isBlank() && model.isBlank() -> "未知设备"
        model.isBlank() -> manufacturer
        manufacturer.isBlank() -> model
        model.startsWith(manufacturer, ignoreCase = true) -> model
        else -> "$manufacturer $model"
    }
}

private fun runtimeModeLabel(
    mode: RuntimeMode,
): String {
    return when (mode) {
        RuntimeMode.UNSELECTED -> "未选择 / Unselected"
        RuntimeMode.REMOTE_DESKTOP -> "连接电脑 / Desktop"
        RuntimeMode.REMOTE_SERVER -> "连接服务器 / Server"
        RuntimeMode.LOCAL_PROOT -> "本地运行（PRoot 骨架）/ Local PRoot"
    }
}

private fun cliPresetDescription(
    preset: CliPermissionPreset,
): String {
    return when (preset) {
        CliPermissionPreset.READ_ONLY ->
            "仅允许读取，限制修改和写入操作。"

        CliPermissionPreset.WORKSPACE ->
            "允许在工作区范围内自动执行操作。"

        CliPermissionPreset.ASK ->
            "执行每个动作前都需要用户确认。"

        CliPermissionPreset.FULL_ACCESS ->
            "减少命令行操作的确认限制，仅建议在可信环境使用。"
    }
}

private val PACKAGE_RULE_REGEX = Regex(
    """^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+(?:\.\*)?$""",
)