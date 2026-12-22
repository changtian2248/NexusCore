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

/** 文件工作台占位（阶段 3 接入外部文件夹动态挂载、文档预览与远端上传进度）。 */
@Composable
fun FilesScreen(state: AppUiState) {
    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item {
            Text("文件工作台（占位）", style = MaterialTheme.typography.titleLarge)
            Text(
                if (state.externalWorkspaceRevoked) {
                    "外部目录授权已失效，请重新授权（不会误报为已挂载）。"
                } else {
                    "外部目录采用动态挂载访问（不整目录复制）；传往远端节点采用上传并显示进度/取消/重试。"
                },
                style = MaterialTheme.typography.bodySmall,
            )
        }
        if (state.files.isEmpty()) {
            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    Text(
                        "尚未挂载外部工作区目录（占位页，阶段 3 接入 SAF 动态挂载）。",
                        modifier = Modifier.padding(16.dp),
                    )
                }
            }
        } else {
            items(state.files, key = { it.path }) { entry ->
                Card(modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.padding(12.dp)) {
                        Text(entry.name, style = MaterialTheme.typography.titleSmall)
                        Text("${entry.path} · ${entry.sizeLabel}", style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }
        if (state.uploads.isNotEmpty()) {
            item { Text("上传任务", style = MaterialTheme.typography.titleMedium) }
            items(state.uploads, key = { it.id }) { task ->
                Card(modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.padding(12.dp)) {
                        Text("${task.fileName} -> ${task.targetNode}", style = MaterialTheme.typography.titleSmall)
                        Text("${task.progressPercent}% · ${task.status}", style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }
    }
}
