package ai.nexuscore.mobile.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.core.models.SystemBridgeMode
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState

/** 系统桥状态页占位：Shizuku / 电脑 ADB / 无线调试三种接入途径与恢复指引（阶段 5 接入真实桥）。 */
@Composable
fun BridgeStatusScreen(
    state: AppUiState,
    actions: AppActions,
) {
    val bridge = state.bridgeStatus
    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            Text("系统桥状态", style = MaterialTheme.typography.titleLarge)
            Text(
                "Shizuku/ADB Shell 能力不会跳过手机操控 App 内授权、应用禁用名单或金融支付类硬禁。",
                style = MaterialTheme.typography.bodySmall,
            )
        }

        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("接入方式：${bridge.mode}", style = MaterialTheme.typography.titleSmall)
                    Text("连接状态：${bridge.state}（自动恢复尝试：${bridge.autoRecoverAttempt}）", style = MaterialTheme.typography.bodySmall)
                    Text(
                        "可用能力：${if (bridge.capabilities.isEmpty()) "无" else bridge.capabilities.joinToString()}",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Text(
                        "未支持/未开放：${if (bridge.unsupportedCapabilities.isEmpty()) "无" else bridge.unsupportedCapabilities.joinToString()}",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    bridge.errorReason?.let {
                        Text("说明：$it", style = MaterialTheme.typography.bodySmall)
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = actions::onRecoverBridge) { Text("尝试恢复连接") }
                    }
                }
            }
        }

        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("选择接入途径（阶段 5 真实激活）", style = MaterialTheme.typography.titleSmall)
                    OutlinedButton(onClick = { actions.onSelectBridgeMode(SystemBridgeMode.SHIZUKU) }) {
                        Text("Shizuku 接入")
                    }
                    OutlinedButton(onClick = { actions.onSelectBridgeMode(SystemBridgeMode.ADB_PC) }) {
                        Text("电脑执行 ADB 命令激活")
                    }
                    OutlinedButton(onClick = { actions.onSelectBridgeMode(SystemBridgeMode.ADB_WIRELESS) }) {
                        Text("手机无线调试激活")
                    }
                }
            }
        }
    }
}
