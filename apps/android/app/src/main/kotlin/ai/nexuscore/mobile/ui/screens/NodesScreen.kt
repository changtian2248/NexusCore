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
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState

/** 节点页占位：扫码 URI 输入、手动添加、节点列表、重连、撤销信任。 */
@Composable
fun NodesScreen(
    state: AppUiState,
    actions: AppActions,
) {
    var qrInput by remember { mutableStateOf("") }
    var nodeName by remember { mutableStateOf("") }
    var address by remember { mutableStateOf("") }
    var port by remember { mutableStateOf("43110") }
    var useTls by remember { mutableStateOf(false) }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            Text("节点", style = MaterialTheme.typography.titleLarge)
            Text("本机节点 ID：${state.localNodeId}", style = MaterialTheme.typography.bodySmall)
        }

        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("扫码连接（CameraX 扫码页由 Astra 接入）", style = MaterialTheme.typography.titleSmall)
                    OutlinedTextField(
                        value = qrInput,
                        onValueChange = { qrInput = it },
                        label = { Text("粘贴 nexuscore://pair?... 地址") },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                    )
                    Button(onClick = { actions.onQrUriScanned(qrInput) }) {
                        Text("解析并发起配对申请")
                    }
                }
            }
        }

        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("手动添加节点", style = MaterialTheme.typography.titleSmall)
                    OutlinedTextField(
                        value = nodeName,
                        onValueChange = { nodeName = it },
                        label = { Text("节点名称（可选）") },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                    )
                    OutlinedTextField(
                        value = address,
                        onValueChange = { address = it },
                        label = { Text("地址 / IP / 域名") },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                    )
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            value = port,
                            onValueChange = { port = it },
                            label = { Text("端口") },
                            modifier = Modifier.weight(1f),
                            singleLine = true,
                        )
                        Checkbox(checked = useTls, onCheckedChange = { useTls = it })
                        Text("TLS")
                    }
                    Button(
                        onClick = {
                            actions.onAddManualNode(nodeName, address, port.toIntOrNull() ?: 0, useTls)
                        },
                    ) {
                        Text("添加节点")
                    }
                }
            }
        }

        item {
            Text("已保存节点（${state.peers.size}）", style = MaterialTheme.typography.titleMedium)
        }

        if (state.peers.isEmpty()) {
            item { Text("尚未添加任何节点。", style = MaterialTheme.typography.bodyMedium) }
        } else {
            items(state.peers, key = { it.id }) { peer ->
                Card(modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("${peer.displayName}（${peer.role}）", style = MaterialTheme.typography.titleSmall)
                        Text("地址：${peer.endpoint}", style = MaterialTheme.typography.bodySmall)
                        Text(
                            "信任：${peer.trustStatus} | 连接：${peer.connectionState} | 重试：${peer.reconnectAttempt}",
                            style = MaterialTheme.typography.bodySmall,
                        )
                        peer.lastError?.let { Text("原因：$it", style = MaterialTheme.typography.bodySmall) }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = { actions.onReconnectNode(peer.id) }) { Text("连接/重连") }
                            OutlinedButton(onClick = { actions.onSelectExecutionNode(peer.id) }) {
                                Text(if (state.selectedNodeId == peer.id) "当前选中" else "设为目标")
                            }
                            OutlinedButton(onClick = { actions.onRevokeLocalNodeTrust(peer.id) }) {
                                Text("撤销信任")
                            }
                        }
                    }
                }
            }
        }
    }
}
