package ai.nexuscore.mobile.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.core.models.OverlayPermissionState
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState

/**
 * 设置页占位：通知前置引导与免打扰、本地启动偏好、悬浮窗权限状态、
 * 用户禁用名单与只读金融/支付硬禁清单。
 */
@Composable
fun SettingsScreen(
    state: AppUiState,
    actions: AppActions,
) {
    var blockInput by remember { mutableStateOf("") }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            Text("设置", style = MaterialTheme.typography.titleLarge)
        }

        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("通知与免打扰", style = MaterialTheme.typography.titleSmall)
                    Text(
                        "系统通知权限：${if (state.notifications.osPermissionGranted) "已授权" else "未授权（启用应用功能前置条件）"}",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("应用内免打扰")
                        Switch(
                            checked = state.notifications.appDndEnabled,
                            onCheckedChange = actions::onToggleAppDnd,
                        )
                    }
                    Text(state.notifications.dndNote, style = MaterialTheme.typography.bodySmall)
                    OutlinedButton(
                        onClick = { actions.onMarkNotificationPermission(!state.notifications.osPermissionGranted) },
                    ) {
                        Text("模拟切换通知权限状态（占位）")
                    }
                }
            }
        }

        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("悬浮窗权限（手机操控前置）", style = MaterialTheme.typography.titleSmall)
                    Text("当前状态：${state.overlayState.permission}", style = MaterialTheme.typography.bodySmall)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { actions.onUpdateOverlayPermission(OverlayPermissionState.GRANTED) }) {
                            Text("模拟已授权")
                        }
                        OutlinedButton(onClick = { actions.onUpdateOverlayPermission(OverlayPermissionState.DENIED) }) {
                            Text("模拟撤销")
                        }
                    }
                }
            }
        }

        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("禁止 AI 操作的应用名单", style = MaterialTheme.typography.titleSmall)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            value = blockInput,
                            onValueChange = { blockInput = it },
                            label = { Text("输入包名或 pkg.*") },
                            modifier = Modifier.weight(1f),
                            singleLine = true,
                        )
                        Button(
                            onClick = {
                                actions.onAddBlocklistPackage(blockInput)
                                blockInput = ""
                            },
                        ) {
                            Text("添加")
                        }
                    }
                    state.userBlocklist.sorted().forEach { pkg ->
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(pkg, style = MaterialTheme.typography.bodySmall)
                            OutlinedButton(onClick = { actions.onRemoveBlocklistPackage(pkg) }) {
                                Text("移除")
                            }
                        }
                    }
                }
            }
        }

        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("金融与支付类硬性禁止（只读，不可关闭）", style = MaterialTheme.typography.titleSmall)
                    Text(
                        "即使用户表示允许、启用高权限预设或接入 Shizuku/ADB，本地执行桥仍会硬拒绝以下应用及支付组件。",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    state.hardBanSamplePackages.forEach { pkg ->
                        Text("• $pkg", style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }

        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("本地 PRoot 运行（阶段 2 后置）", style = MaterialTheme.typography.titleSmall)
                    Text(state.localRuntime.deferredNotice, style = MaterialTheme.typography.bodySmall)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("打开 App 时启动本地引擎")
                        Switch(
                            checked = state.localRuntime.autoStartOnLaunch,
                            onCheckedChange = actions::onSetLocalAutoStart,
                        )
                    }
                }
            }
        }

        if (state.controlAuditHistory.isNotEmpty()) {
            item { Text("近期手机操控审计", style = MaterialTheme.typography.titleMedium) }
            items(state.controlAuditHistory.take(10)) { record ->
                Card(modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.padding(10.dp)) {
                        Text("${record.taskId} · ${record.status}", style = MaterialTheme.typography.bodySmall)
                        Text("来源：${record.stopSource ?: "-"} | 时间：${record.recordedAtIso}", style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }
    }
}
