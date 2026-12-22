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
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.core.models.CliPermissionPreset
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState

/** CLI 终端页占位（阶段 2/3 接入 PRoot 容器终端，当前显示权限档位与命令输入占位）。 */
@Composable
fun TerminalScreen(
    state: AppUiState,
    actions: AppActions,
) {
    var cmd by remember { mutableStateOf("") }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("终端（占位）", style = MaterialTheme.typography.titleLarge)
        Text("当前 CLI 权限档位：${state.cliPermissionPreset.label}", style = MaterialTheme.typography.bodySmall)
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf(
                CliPermissionPreset.READ_ONLY,
                CliPermissionPreset.WORKSPACE,
                CliPermissionPreset.ASK,
            ).forEach { preset ->
                FilterChip(
                    selected = state.cliPermissionPreset == preset,
                    onClick = { actions.onSetCliPermission(preset) },
                    label = { Text(preset.label.take(4)) },
                )
            }
        }
        Card(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f),
        ) {
            LazyColumn(
                modifier = Modifier.padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                items(state.terminalOutputLines) { line ->
                    Text(line, style = MaterialTheme.typography.bodySmall)
                }
            }
        }
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = cmd,
                onValueChange = { cmd = it },
                label = { Text("输入命令（占位）") },
                modifier = Modifier.weight(1f),
                singleLine = true,
            )
            Button(
                onClick = {
                    actions.onRunTerminalCommandPlaceholder(cmd)
                    cmd = ""
                },
            ) {
                Text("执行")
            }
        }
    }
}
