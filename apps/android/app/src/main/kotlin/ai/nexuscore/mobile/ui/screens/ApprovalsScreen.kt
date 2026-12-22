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
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.core.models.PhoneControlSessionStatus
import ai.nexuscore.mobile.core.models.PhoneControlStopSource
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState

/**
 * 审批页占位：
 * - 普通节点审批条目（approvals.list）
 * - 手机操控任务级授权（明确展示发起节点、任务 ID、用途、悬浮窗状态与强停按钮）
 */
@Composable
fun ApprovalsScreen(
    state: AppUiState,
    actions: AppActions,
) {
    val active = state.activeControlSession
    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            Text("审批与手机操控授权", style = MaterialTheme.typography.titleLarge)
            Text(
                "Harness 高权限或 Shizuku/ADB 桥均不能跳过本页的手机操控任务级授权。",
                style = MaterialTheme.typography.bodySmall,
            )
        }

        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("当前手机操控会话", style = MaterialTheme.typography.titleSmall)
                    Text(
                        "悬浮窗权限：${state.overlayState.permission} | 可见：${state.overlayState.visible} | 停止按钮：${state.overlayState.showingStopButton}",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    if (active == null) {
                        Text("暂无手机操控授权请求。", style = MaterialTheme.typography.bodyMedium)
                    } else {
                        Text("任务 ID：${active.taskId}", style = MaterialTheme.typography.bodySmall)
                        Text("发起节点：${active.initiatingNodeId}", style = MaterialTheme.typography.bodySmall)
                        Text("操作用途：${active.purpose}", style = MaterialTheme.typography.bodySmall)
                        Text("状态：${active.status}（版本 v${active.version}）", style = MaterialTheme.typography.bodySmall)
                        active.stopSource?.let {
                            Text("停止来源：$it（取消队列 ${active.cancelledActionCount} 条）", style = MaterialTheme.typography.bodySmall)
                        }
                        if (active.status == PhoneControlSessionStatus.AWAITING_AUTH) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Button(
                                    onClick = { actions.onApprovePhoneControl(active.authRequestHash, active.version) },
                                ) {
                                    Text("批准本次任务")
                                }
                                OutlinedButton(onClick = { actions.onDenyPhoneControl("用户在审批页拒绝") }) {
                                    Text("拒绝")
                                }
                            }
                        } else if (!active.status.isTerminal) {
                            Button(
                                onClick = { actions.onStopPhoneControl(PhoneControlStopSource.OVERLAY_STOP_BUTTON) },
                            ) {
                                Text("× 强制停止并取消队列")
                            }
                        }
                    }
                }
            }
        }

        item {
            Text("远程审批条目（${state.approvals.size}）", style = MaterialTheme.typography.titleMedium)
        }
        if (state.approvals.isEmpty()) {
            item { Text("暂无待处理远程审批。", style = MaterialTheme.typography.bodyMedium) }
        } else {
            items(state.approvals, key = { it.id }) { item ->
                Card(modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.padding(12.dp)) {
                        Text(item.title, style = MaterialTheme.typography.titleSmall)
                        Text("${item.sourceNode} · ${item.kind} · 风险：${item.risk} · ${item.status}", style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }
    }
}
