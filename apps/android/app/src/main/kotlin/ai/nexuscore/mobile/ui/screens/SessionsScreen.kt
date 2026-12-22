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
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.ui.state.AppUiState

/** 会话页占位（远程会话由实际执行节点持有；待 Astra 精修列表与聊天界面）。 */
@Composable
fun SessionsScreen(state: AppUiState) {
    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item {
            Text("会话", style = MaterialTheme.typography.titleLarge)
            Text(
                "连接已配对节点后可通过节点 RPC `sessions.list` 拉取远程会话。",
                style = MaterialTheme.typography.bodySmall,
            )
        }
        if (state.sessions.isEmpty()) {
            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    Text(
                        "暂无会话数据（占位页）。",
                        modifier = Modifier.padding(16.dp),
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
        } else {
            items(state.sessions, key = { it.id }) { session ->
                Card(modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.padding(12.dp)) {
                        Text(session.title, style = MaterialTheme.typography.titleSmall)
                        Text("${session.nodeName} · ${session.harness} · ${session.status}", style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }
    }
}
