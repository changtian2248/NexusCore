package ai.nexuscore.mobile.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState

/** 任务页占位（展示任务状态与执行节点选择）。 */
@Composable
fun TasksScreen(
    state: AppUiState,
    actions: AppActions,
) {
    val activeNode = state.peers.firstOrNull { it.id == state.selectedNodeId }
    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item {
            Text("任务", style = MaterialTheme.typography.titleLarge)
            Text(
                "当前执行节点：${activeNode?.displayName ?: "未选择"}",
                style = MaterialTheme.typography.bodyMedium,
            )
            if (state.peers.isNotEmpty()) {
                state.peers.forEach { peer ->
                    OutlinedButton(
                        onClick = { actions.onSelectExecutionNode(peer.id) },
                        modifier = Modifier.padding(top = 4.dp),
                    ) {
                        Text("切换到：${peer.displayName}")
                    }
                }
            }
        }
        if (state.tasks.isEmpty()) {
            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    Text(
                        "暂无任务（占位页）。连接节点后可通过 `tasks.list` RPC 同步。",
                        modifier = Modifier.padding(16.dp),
                    )
                }
            }
        } else {
            items(state.tasks, key = { it.id }) { task ->
                Card(modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.padding(12.dp)) {
                        Text(task.title, style = MaterialTheme.typography.titleSmall)
                        Text("${task.executionNode} · ${task.status} · P${task.priority}", style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }
    }
}
