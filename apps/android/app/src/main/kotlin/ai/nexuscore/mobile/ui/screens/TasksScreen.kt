package ai.nexuscore.mobile.ui.screens

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.core.models.TaskSummary
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState

private const val SORT_PRIORITY_DESC = "优先级数值从大到小"
private const val SORT_PRIORITY_ASC = "优先级数值从小到大"

private enum class TaskStatusGroup {
    RUNNING,
    WAITING,
    COMPLETED,
    FAILED,
    OTHER,
}

/**
 * 任务页。
 *
 * 任务数据只读消费 AppUiState，本地负责搜索、筛选、排序与详情展示。
 * 不直接调用网络、执行桥或手机操控引擎。
 */
@Composable
fun TasksScreen(
    state: AppUiState,
    @Suppress("UNUSED_PARAMETER") actions: AppActions? = null,
    modifier: Modifier = Modifier,
) {
    // TODO：AppActions 提供正式任务创建、取消、重试等接口后再接入对应操作。
    // 任务操作不得替代手机操控任务级授权或对外动作二次确认。

    val taskList: List<TaskSummary> = state.tasks

    var keyword by rememberSaveable { mutableStateOf("") }
    var selectedStatus by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedNode by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedSort by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedTaskId by rememberSaveable { mutableStateOf<String?>(null) }

    val focusManager = LocalFocusManager.current

    val statusOptions = remember(taskList) {
        taskList
            .map { taskStatusLabel(it.status) }
            .distinct()
            .sorted()
    }

    val nodeOptions = remember(taskList) {
        taskList
            .map { taskNodeLabel(it.executionNode) }
            .distinct()
            .sorted()
    }

    val runningCount = remember(taskList) {
        taskList.count {
            taskStatusGroup(it.status) == TaskStatusGroup.RUNNING
        }
    }

    val waitingCount = remember(taskList) {
        taskList.count {
            taskStatusGroup(it.status) == TaskStatusGroup.WAITING
        }
    }

    val failedCount = remember(taskList) {
        taskList.count {
            taskStatusGroup(it.status) == TaskStatusGroup.FAILED
        }
    }

    val filteredTasks = remember(
        taskList,
        keyword,
        selectedStatus,
        selectedNode,
        selectedSort,
    ) {
        val query = keyword.trim()

        val result = taskList.filter { task ->
            val matchesKeyword = query.isEmpty() ||
                task.title.contains(query, ignoreCase = true) ||
                task.id.contains(query, ignoreCase = true) ||
                task.executionNode.contains(query, ignoreCase = true) ||
                task.status.contains(query, ignoreCase = true) ||
                taskStatusLabel(task.status).contains(query, ignoreCase = true)

            val matchesStatus = selectedStatus == null ||
                taskStatusLabel(task.status) == selectedStatus

            val matchesNode = selectedNode == null ||
                taskNodeLabel(task.executionNode) == selectedNode

            matchesKeyword && matchesStatus && matchesNode
        }

        when (selectedSort) {
            SORT_PRIORITY_DESC -> result.sortedByDescending { it.priority }
            SORT_PRIORITY_ASC -> result.sortedBy { it.priority }
            else -> result
        }
    }

    val hasFilters = keyword.isNotBlank() ||
        selectedStatus != null ||
        selectedNode != null

    val canReset = hasFilters || selectedSort != null

    val resetFilters: () -> Unit = {
        keyword = ""
        selectedStatus = null
        selectedNode = null
        selectedSort = null
        focusManager.clearFocus()
    }

    val selectedTask = taskList.firstOrNull {
        it.id == selectedTaskId
    }

    LaunchedEffect(taskList, selectedTaskId) {
        if (selectedTaskId != null && selectedTask == null) {
            selectedTaskId = null
        }
    }

    LazyColumn(
        modifier = modifier
            .fillMaxSize()
            .imePadding(),
        contentPadding = PaddingValues(
            start = 16.dp,
            top = 16.dp,
            end = 16.dp,
            bottom = 24.dp,
        ),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item(key = "tasks_header") {
            Column(
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = "任务",
                        style = MaterialTheme.typography.headlineSmall,
                        fontWeight = FontWeight.SemiBold,
                    )

                    Text(
                        text = "共 ${taskList.size} 项",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                Text(
                    text = "查看任务进度、执行节点与优先级",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        if (taskList.isEmpty()) {
            item(key = "tasks_empty") {
                TaskEmptyState(
                    title = "暂无任务",
                    description = "当前没有可显示的任务。收到任务数据后，将在这里展示。",
                )
            }

            if (canReset) {
                item(key = "tasks_empty_reset") {
                    TextButton(onClick = resetFilters) {
                        Text("重置筛选条件")
                    }
                }
            }
        } else {
            item(key = "tasks_overview") {
                TaskOverview(
                    runningCount = runningCount,
                    waitingCount = waitingCount,
                    failedCount = failedCount,
                )
            }

            item(key = "tasks_search") {
                OutlinedTextField(
                    value = keyword,
                    onValueChange = { keyword = it },
                    modifier = Modifier.fillMaxWidth(),
                    singleLine = true,
                    label = {
                        Text("搜索任务")
                    },
                    placeholder = {
                        Text(
                            text = "任务名称、ID 或执行节点",
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    },
                    trailingIcon = if (keyword.isNotEmpty()) {
                        {
                            TextButton(
                                onClick = { keyword = "" },
                            ) {
                                Text("清空")
                            }
                        }
                    } else {
                        null
                    },
                    keyboardOptions = KeyboardOptions(
                        imeAction = ImeAction.Search,
                    ),
                    keyboardActions = KeyboardActions(
                        onSearch = {
                            focusManager.clearFocus()
                        },
                    ),
                    shape = RoundedCornerShape(12.dp),
                )
            }

            item(key = "tasks_filters") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TaskFilterMenu(
                        defaultLabel = "全部状态",
                        selectedValue = selectedStatus,
                        options = statusOptions,
                        onSelected = { selectedStatus = it },
                    )

                    TaskFilterMenu(
                        defaultLabel = "全部节点",
                        selectedValue = selectedNode,
                        options = nodeOptions,
                        onSelected = { selectedNode = it },
                    )

                    TaskFilterMenu(
                        defaultLabel = "默认排序",
                        selectedValue = selectedSort,
                        options = listOf(
                            SORT_PRIORITY_DESC,
                            SORT_PRIORITY_ASC,
                        ),
                        onSelected = { selectedSort = it },
                    )
                }
            }

            item(key = "tasks_result_header") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 40.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = if (hasFilters) {
                            "筛选结果（${filteredTasks.size}）"
                        } else {
                            "任务列表（${filteredTasks.size}）"
                        },
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Medium,
                    )

                    if (canReset) {
                        TextButton(
                            onClick = resetFilters,
                        ) {
                            Text("重置")
                        }
                    }
                }
            }

            if (filteredTasks.isEmpty()) {
                item(key = "tasks_no_results") {
                    TaskEmptyState(
                        title = "没有匹配的任务",
                        description = "请尝试其他关键词，或调整任务状态和执行节点。",
                        actionLabel = "清除筛选",
                        onAction = resetFilters,
                    )
                }
            } else {
                items(
                    items = filteredTasks,
                    key = { task -> "task_${task.id}" },
                ) { task ->
                    TaskListCard(
                        task = task,
                        onClick = {
                            focusManager.clearFocus()
                            selectedTaskId = task.id
                        },
                    )
                }
            }
        }
    }

    if (selectedTask != null) {
        TaskDetailDialog(
            task = selectedTask,
            onDismiss = {
                selectedTaskId = null
            },
        )
    }
}

@Composable
private fun TaskOverview(
    runningCount: Int,
    waitingCount: Int,
    failedCount: Int,
) {
    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(
                    horizontal = 12.dp,
                    vertical = 16.dp,
                ),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TaskOverviewItem(
                label = "执行中",
                count = runningCount,
                countColor = MaterialTheme.colorScheme.primary,
                modifier = Modifier.weight(1f),
            )

            TaskOverviewItem(
                label = "等待中",
                count = waitingCount,
                countColor = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier.weight(1f),
            )

            TaskOverviewItem(
                label = "失败",
                count = failedCount,
                countColor = if (failedCount > 0) {
                    MaterialTheme.colorScheme.error
                } else {
                    MaterialTheme.colorScheme.onSurface
                },
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun TaskOverviewItem(
    label: String,
    count: Int,
    countColor: Color,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier,
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = count.toString(),
            style = MaterialTheme.typography.headlineSmall,
            fontWeight = FontWeight.SemiBold,
            color = countColor,
        )

        Text(
            text = label,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun TaskFilterMenu(
    defaultLabel: String,
    selectedValue: String?,
    options: List<String>,
    onSelected: (String?) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val focusManager = LocalFocusManager.current

    Box {
        OutlinedButton(
            onClick = {
                focusManager.clearFocus()
                expanded = true
            },
            shape = RoundedCornerShape(10.dp),
            contentPadding = PaddingValues(
                horizontal = 12.dp,
                vertical = 8.dp,
            ),
        ) {
            Text(
                text = selectedValue ?: defaultLabel,
                modifier = Modifier.widthIn(max = 168.dp),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.labelLarge,
                color = if (selectedValue != null) {
                    MaterialTheme.colorScheme.primary
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
            )

            Spacer(modifier = Modifier.width(6.dp))

            Text(
                text = if (expanded) "▴" else "▾",
                style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
            modifier = Modifier
                .widthIn(min = 160.dp, max = 300.dp)
                .heightIn(max = 360.dp),
        ) {
            DropdownMenuItem(
                text = {
                    TaskMenuOption(
                        label = defaultLabel,
                        selected = selectedValue == null,
                    )
                },
                onClick = {
                    expanded = false
                    onSelected(null)
                },
            )

            options.forEach { option ->
                DropdownMenuItem(
                    text = {
                        TaskMenuOption(
                            label = option,
                            selected = selectedValue == option,
                        )
                    },
                    onClick = {
                        expanded = false
                        onSelected(option)
                    },
                )
            }
        }
    }
}

@Composable
private fun TaskMenuOption(
    label: String,
    selected: Boolean,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            text = label,
            modifier = Modifier.weight(1f),
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = if (selected) {
                FontWeight.SemiBold
            } else {
                FontWeight.Normal
            },
            color = if (selected) {
                MaterialTheme.colorScheme.primary
            } else {
                MaterialTheme.colorScheme.onSurface
            },
        )

        if (selected) {
            Text(
                text = "✓",
                color = MaterialTheme.colorScheme.primary,
                fontWeight = FontWeight.SemiBold,
            )
        }
    }
}

@Composable
private fun TaskListCard(
    task: TaskSummary,
    onClick: () -> Unit,
) {
    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(
                    role = Role.Button,
                    onClickLabel = "查看任务详情",
                    onClick = onClick,
                )
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = task.title.ifBlank { "未命名任务" },
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                TaskStatusBadge(
                    status = task.status,
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = "执行节点：${taskNodeLabel(task.executionNode)}",
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )

                Text(
                    text = "优先级 ${task.priority}",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = "ID：${task.id.ifBlank { "未提供" }}",
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )

                Text(
                    text = "查看详情 ›",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
        }
    }
}

@Composable
private fun TaskStatusBadge(
    status: String,
) {
    val colors = MaterialTheme.colorScheme

    val containerColor = when (taskStatusGroup(status)) {
        TaskStatusGroup.RUNNING -> colors.primaryContainer
        TaskStatusGroup.WAITING -> colors.secondaryContainer
        TaskStatusGroup.COMPLETED -> colors.tertiaryContainer
        TaskStatusGroup.FAILED -> colors.errorContainer
        TaskStatusGroup.OTHER -> colors.surfaceVariant
    }

    val contentColor = when (taskStatusGroup(status)) {
        TaskStatusGroup.RUNNING -> colors.onPrimaryContainer
        TaskStatusGroup.WAITING -> colors.onSecondaryContainer
        TaskStatusGroup.COMPLETED -> colors.onTertiaryContainer
        TaskStatusGroup.FAILED -> colors.onErrorContainer
        TaskStatusGroup.OTHER -> colors.onSurfaceVariant
    }

    Surface(
        shape = RoundedCornerShape(6.dp),
        color = containerColor,
        contentColor = contentColor,
    ) {
        Text(
            text = taskStatusLabel(status),
            modifier = Modifier
                .widthIn(max = 124.dp)
                .padding(
                    horizontal = 9.dp,
                    vertical = 5.dp,
                ),
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.Medium,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun TaskEmptyState(
    title: String,
    description: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(
                    horizontal = 24.dp,
                    vertical = 36.dp,
                ),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Medium,
            )

            Text(
                text = description,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            if (actionLabel != null && onAction != null) {
                Spacer(modifier = Modifier.height(2.dp))

                OutlinedButton(
                    onClick = onAction,
                    shape = RoundedCornerShape(10.dp),
                ) {
                    Text(actionLabel)
                }
            }
        }
    }
}

@Composable
private fun TaskDetailDialog(
    task: TaskSummary,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                text = "任务详情",
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(18.dp),
            ) {
                Column(
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    SelectionContainer {
                        Text(
                            text = task.title.ifBlank { "未命名任务" },
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }

                    TaskStatusBadge(status = task.status)
                }

                TaskDetailField(
                    label = "任务 ID",
                    value = task.id.ifBlank { "未提供" },
                )

                TaskDetailField(
                    label = "执行节点",
                    value = taskNodeLabel(task.executionNode),
                )

                TaskDetailField(
                    label = "优先级",
                    value = task.priority.toString(),
                )

                TaskDetailField(
                    label = "当前状态",
                    value = taskStatusLabel(task.status),
                )

                if (
                    task.status.isNotBlank() &&
                    task.status.trim() != taskStatusLabel(task.status)
                ) {
                    TaskDetailField(
                        label = "原始状态",
                        value = task.status,
                    )
                }

                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp),
                    color = MaterialTheme.colorScheme.surfaceVariant,
                ) {
                    Text(
                        text = "任务状态不代表手机操控权限。涉及手机操控的任务仍需单独授权，发送消息或发布内容还需二次确认。",
                        modifier = Modifier.padding(12.dp),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = onDismiss,
            ) {
                Text("关闭")
            }
        },
        shape = RoundedCornerShape(20.dp),
    )
}

@Composable
private fun TaskDetailField(
    label: String,
    value: String,
) {
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        SelectionContainer {
            Text(
                text = value,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
    }
}

private fun taskNodeLabel(node: String): String {
    return node.trim().ifBlank { "未指定执行节点" }
}

/**
 * TaskSummary.status 为字符串，仅进行展示层本地化。
 * 未识别的状态保留原始文案，不推断为执行成功。
 */
private fun taskStatusLabel(status: String): String {
    val raw = status.trim()

    return when (raw.lowercase()) {
        "created" -> "已创建"
        "pending" -> "待处理"
        "queued", "in_queue" -> "排队中"
        "waiting" -> "等待中"
        "scheduled" -> "已计划"
        "ready" -> "待执行"
        "running", "executing", "in_progress" -> "执行中"
        "retrying" -> "重试中"
        "paused" -> "已暂停"
        "blocked" -> "已阻塞"
        "awaiting_approval", "waiting_approval", "pending_approval" -> "待审批"
        "awaiting_auth", "awaiting_authorization" -> "待授权"
        "awaiting_external_confirm" -> "待对外操作确认"
        "awaiting_input", "waiting_input" -> "等待输入"
        "completed", "done", "finished" -> "已完成"
        "succeeded", "success" -> "已成功"
        "failed", "error" -> "失败"
        "cancelled", "canceled" -> "已取消"
        "cancelling", "canceling" -> "取消中"
        "stopped" -> "已停止"
        "interrupted" -> "已中断"
        "timed_out", "timeout" -> "已超时"
        "rejected" -> "已拒绝"
        "denied" -> "未获批准"
        "expired" -> "已过期"
        "" -> "状态未知"
        else -> raw
    }
}

private fun taskStatusGroup(status: String): TaskStatusGroup {
    return when (taskStatusLabel(status)) {
        "执行中",
        "运行中",
        "进行中",
        "重试中",
        -> TaskStatusGroup.RUNNING

        "待处理",
        "排队中",
        "等待中",
        "待执行",
        "待审批",
        "待授权",
        "待对外操作确认",
        "等待输入",
        -> TaskStatusGroup.WAITING

        "已完成",
        "已成功",
        "成功",
        -> TaskStatusGroup.COMPLETED

        "失败",
        "已失败",
        "执行失败",
        -> TaskStatusGroup.FAILED

        else -> TaskStatusGroup.OTHER
    }
}