package ai.nexuscore.mobile.ui.screens

import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.core.models.SessionSummary
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * 会话列表。
 *
 * 数据来源仅为 AppUiState.sessions。
 * 搜索、筛选、排序与详情展示均在本地完成，不改变远端会话状态。
 */
@Suppress("UNUSED_PARAMETER")
@Composable
fun SessionsScreen(
    state: AppUiState,
    actions: AppActions,
) {
    val sessions = state.sessions
    val focusManager = LocalFocusManager.current
    val listState = rememberLazyListState()

    var keyword by rememberSaveable { mutableStateOf("") }
    var selectedNode by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedHarness by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedStatus by rememberSaveable { mutableStateOf<String?>(null) }
    var newestFirst by rememberSaveable { mutableStateOf(true) }

    var detailSessionId by rememberSaveable { mutableStateOf<String?>(null) }
    var detailNodeName by rememberSaveable { mutableStateOf<String?>(null) }

    val nodeOptions = remember(sessions) {
        sessions.map { it.nodeName }
            .distinct()
            .sorted()
    }

    val harnessOptions = remember(sessions) {
        sessions.map { it.harness }
            .distinct()
            .sorted()
    }

    val statusOptions = remember(sessions) {
        sessions.map { it.status }
            .distinct()
            .sortedBy { sessionStatusLabel(it) }
    }

    val hasFilters = keyword.isNotBlank() ||
        selectedNode != null ||
        selectedHarness != null ||
        selectedStatus != null

    val sessionRows = remember(sessions) {
        sessions.map { session ->
            SessionRowData(
                session = session,
                updatedInstant = parseSessionInstant(session.updatedAt),
            )
        }
    }

    val filteredRows = remember(
        sessionRows,
        keyword,
        selectedNode,
        selectedHarness,
        selectedStatus,
        newestFirst,
    ) {
        val query = keyword.trim()

        val matched = sessionRows.filter { row ->
            val session = row.session

            val matchesKeyword = query.isEmpty() ||
                session.title.contains(query, ignoreCase = true) ||
                session.id.contains(query, ignoreCase = true) ||
                session.nodeName.contains(query, ignoreCase = true) ||
                session.harness.contains(query, ignoreCase = true) ||
                session.status.contains(query, ignoreCase = true) ||
                sessionStatusLabel(session.status).contains(
                    query,
                    ignoreCase = true,
                )

            matchesKeyword &&
                (selectedNode == null || session.nodeName == selectedNode) &&
                (selectedHarness == null || session.harness == selectedHarness) &&
                (selectedStatus == null || session.status == selectedStatus)
        }

        matched.sortedWith(
            Comparator { first, second ->
                val firstTime = first.updatedInstant
                val secondTime = second.updatedInstant

                when {
                    firstTime == null && secondTime == null -> 0
                    firstTime == null -> 1
                    secondTime == null -> -1
                    newestFirst -> secondTime.compareTo(firstTime)
                    else -> firstTime.compareTo(secondTime)
                }
            },
        )
    }

    val detailSession = sessions.firstOrNull {
        it.id == detailSessionId && it.nodeName == detailNodeName
    }

    fun clearFilters() {
        keyword = ""
        selectedNode = null
        selectedHarness = null
        selectedStatus = null
        focusManager.clearFocus()
    }

    fun closeDetail() {
        detailSessionId = null
        detailNodeName = null
    }

    LaunchedEffect(
        keyword,
        selectedNode,
        selectedHarness,
        selectedStatus,
        newestFirst,
    ) {
        if (listState.firstVisibleItemIndex > 0 ||
            listState.firstVisibleItemScrollOffset > 0
        ) {
            listState.scrollToItem(0)
        }
    }

    LaunchedEffect(detailSessionId, detailNodeName, sessions) {
        if (detailSessionId != null && detailSession == null) {
            closeDetail()
        }
    }

    // TODO：AppActions 补充会话刷新、新建会话及打开会话消息的接口后，
    // 在此接入对应操作。当前仅展示已有会话摘要，不模拟远端执行结果。

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp)
                .padding(top = 16.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "会话",
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.onBackground,
                )

                Spacer(modifier = Modifier.width(10.dp))

                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = MaterialTheme.colorScheme.surfaceVariant,
                    contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                ) {
                    Text(
                        text = sessions.size.toString(),
                        modifier = Modifier.padding(
                            horizontal = 9.dp,
                            vertical = 3.dp,
                        ),
                        style = MaterialTheme.typography.labelMedium,
                    )
                }

                Spacer(modifier = Modifier.weight(1f))

                if (hasFilters) {
                    TextButton(
                        onClick = { clearFilters() },
                    ) {
                        Text("清空筛选")
                    }
                }
            }

            Spacer(modifier = Modifier.height(12.dp))

            OutlinedTextField(
                value = keyword,
                onValueChange = { keyword = it },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                placeholder = {
                    Text(
                        text = "搜索会话、节点或会话 ID",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                },
                trailingIcon = {
                    if (keyword.isNotEmpty()) {
                        TextButton(
                            onClick = { keyword = "" },
                        ) {
                            Text("清除")
                        }
                    }
                },
                keyboardOptions = KeyboardOptions(
                    imeAction = ImeAction.Search,
                ),
                keyboardActions = KeyboardActions(
                    onSearch = { focusManager.clearFocus() },
                ),
                textStyle = MaterialTheme.typography.bodyMedium,
            )

            Spacer(modifier = Modifier.height(8.dp))

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                SessionFilterMenu(
                    title = "节点",
                    options = nodeOptions,
                    selected = selectedNode,
                    optionLabel = { it.ifBlank { "未命名节点" } },
                    onSelected = { selectedNode = it },
                )

                SessionFilterMenu(
                    title = "状态",
                    options = statusOptions,
                    selected = selectedStatus,
                    optionLabel = { sessionStatusLabel(it) },
                    onSelected = { selectedStatus = it },
                )

                SessionFilterMenu(
                    title = "执行环境",
                    options = harnessOptions,
                    selected = selectedHarness,
                    optionLabel = { it.ifBlank { "未指定环境" } },
                    onSelected = { selectedHarness = it },
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = if (hasFilters) {
                        "找到 ${filteredRows.size} 条会话"
                    } else {
                        "全部会话 · ${sessions.size} 条"
                    },
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )

                TextButton(
                    onClick = {
                        focusManager.clearFocus()
                        newestFirst = !newestFirst
                    },
                    enabled = filteredRows.size > 1,
                    contentPadding = PaddingValues(
                        horizontal = 4.dp,
                        vertical = 4.dp,
                    ),
                ) {
                    Text(
                        text = if (newestFirst) {
                            "最新更新 ↓"
                        } else {
                            "最早更新 ↑"
                        },
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            }
        }

        if (filteredRows.isEmpty()) {
            SessionEmptyState(
                hasFilters = hasFilters,
                hasSessions = sessions.isNotEmpty(),
                onClearFilters = { clearFilters() },
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
            )
        } else {
            LazyColumn(
                state = listState,
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
                contentPadding = PaddingValues(
                    start = 16.dp,
                    end = 16.dp,
                    top = 4.dp,
                    bottom = 24.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                items(
                    items = filteredRows,
                    key = { row ->
                        val session = row.session
                        "${session.nodeName.length}:${session.nodeName}:${session.id}"
                    },
                ) { row ->
                    SessionSummaryCard(
                        row = row,
                        onClick = {
                            focusManager.clearFocus()
                            detailSessionId = row.session.id
                            detailNodeName = row.session.nodeName
                        },
                    )
                }
            }
        }
    }

    if (detailSession != null) {
        SessionDetailDialog(
            session = detailSession,
            onDismiss = { closeDetail() },
        )
    }
}

@Composable
private fun SessionSummaryCard(
    row: SessionRowData,
    onClick: () -> Unit,
) {
    val session = row.session

    OutlinedCard(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(
                role = Role.Button,
                onClickLabel = "查看会话详情",
                onClick = onClick,
            ),
        shape = RoundedCornerShape(14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = session.title.ifBlank { "未命名会话" },
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                Spacer(modifier = Modifier.width(12.dp))

                SessionStatusBadge(
                    status = session.status,
                )
            }

            Spacer(modifier = Modifier.height(12.dp))

            SessionSummaryField(
                label = "所属节点",
                value = session.nodeName.ifBlank { "未命名节点" },
            )

            Spacer(modifier = Modifier.height(6.dp))

            SessionSummaryField(
                label = "执行环境",
                value = session.harness.ifBlank { "未指定" },
            )

            Spacer(modifier = Modifier.height(14.dp))

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(1.dp)
                    .background(
                        MaterialTheme.colorScheme.outlineVariant,
                    ),
            )

            Spacer(modifier = Modifier.height(12.dp))

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "更新于 ${
                        formatSessionTime(
                            raw = session.updatedAt,
                            instant = row.updatedInstant,
                        )
                    }",
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )

                Spacer(modifier = Modifier.width(8.dp))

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
private fun SessionSummaryField(
    label: String,
    value: String,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        Spacer(modifier = Modifier.width(12.dp))

        Text(
            text = value,
            modifier = Modifier.weight(1f),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun SessionStatusBadge(
    status: String,
) {
    val colors = MaterialTheme.colorScheme

    val (containerColor, contentColor) = when (
        status.trim().lowercase(Locale.ROOT)
    ) {
        "running",
        "active",
        "executing",
        "in_progress",
        "运行中",
        "执行中",
        "活跃",
        -> colors.primaryContainer to colors.onPrimaryContainer

        "pending",
        "waiting",
        "queued",
        "paused",
        "awaiting_approval",
        "waiting_for_input",
        "等待中",
        "排队中",
        "已暂停",
        "等待审批",
        "等待输入",
        -> colors.tertiaryContainer to colors.onTertiaryContainer

        "failed",
        "error",
        "interrupted",
        "失败",
        "出错",
        "已中断",
        -> colors.errorContainer to colors.onErrorContainer

        "completed",
        "finished",
        "succeeded",
        "success",
        "已完成",
        "成功",
        -> colors.secondaryContainer to colors.onSecondaryContainer

        else -> colors.surfaceVariant to colors.onSurfaceVariant
    }

    Surface(
        shape = RoundedCornerShape(8.dp),
        color = containerColor,
        contentColor = contentColor,
    ) {
        Text(
            text = sessionStatusLabel(status),
            modifier = Modifier
                .widthIn(max = 120.dp)
                .padding(horizontal = 10.dp, vertical = 5.dp),
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun SessionFilterMenu(
    title: String,
    options: List<String>,
    selected: String?,
    optionLabel: (String) -> String,
    onSelected: (String?) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val focusManager = LocalFocusManager.current

    Box {
        FilterChip(
            selected = selected != null,
            enabled = options.isNotEmpty() || selected != null,
            onClick = {
                focusManager.clearFocus()
                expanded = true
            },
            label = {
                Text(
                    text = if (selected == null) {
                        "全部$title"
                    } else {
                        "$title：${optionLabel(selected)}"
                    },
                    modifier = Modifier.widthIn(max = 168.dp),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            },
            trailingIcon = {
                Text(
                    text = if (expanded) "▴" else "▾",
                    style = MaterialTheme.typography.labelMedium,
                )
            },
        )

        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
            modifier = Modifier
                .widthIn(min = 160.dp, max = 280.dp)
                .heightIn(max = 320.dp),
        ) {
            DropdownMenuItem(
                text = {
                    Text(
                        text = "全部$title",
                        color = if (selected == null) {
                            MaterialTheme.colorScheme.primary
                        } else {
                            MaterialTheme.colorScheme.onSurface
                        },
                        fontWeight = if (selected == null) {
                            FontWeight.SemiBold
                        } else {
                            FontWeight.Normal
                        },
                    )
                },
                onClick = {
                    expanded = false
                    onSelected(null)
                },
            )

            options.forEach { option ->
                val isSelected = option == selected

                DropdownMenuItem(
                    text = {
                        Text(
                            text = optionLabel(option),
                            color = if (isSelected) {
                                MaterialTheme.colorScheme.primary
                            } else {
                                MaterialTheme.colorScheme.onSurface
                            },
                            fontWeight = if (isSelected) {
                                FontWeight.SemiBold
                            } else {
                                FontWeight.Normal
                            },
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    },
                    trailingIcon = {
                        if (isSelected) {
                            Text(
                                text = "✓",
                                color = MaterialTheme.colorScheme.primary,
                            )
                        }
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
private fun SessionEmptyState(
    hasFilters: Boolean,
    hasSessions: Boolean,
    onClearFilters: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier,
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 32.dp, vertical = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surfaceVariant,
            ) {
                Text(
                    text = if (hasFilters && hasSessions) "搜索" else "会话",
                    modifier = Modifier.padding(
                        horizontal = 18.dp,
                        vertical = 14.dp,
                    ),
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            Spacer(modifier = Modifier.height(16.dp))

            Text(
                text = if (hasFilters && hasSessions) {
                    "没有匹配的会话"
                } else {
                    "暂无会话"
                },
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Medium,
                color = MaterialTheme.colorScheme.onSurface,
            )

            Spacer(modifier = Modifier.height(8.dp))

            Text(
                text = if (hasFilters && hasSessions) {
                    "请尝试其他关键词或调整筛选条件。"
                } else {
                    "节点同步的会话将在这里显示。"
                },
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            if (hasFilters) {
                Spacer(modifier = Modifier.height(8.dp))

                TextButton(
                    onClick = onClearFilters,
                ) {
                    Text("清空筛选条件")
                }
            }
        }
    }
}

@Composable
private fun SessionDetailDialog(
    session: SessionSummary,
    onDismiss: () -> Unit,
) {
    val updatedInstant = remember(session.updatedAt) {
        parseSessionInstant(session.updatedAt)
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                text = "会话详情",
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                SelectionContainer {
                    Text(
                        text = session.title.ifBlank { "未命名会话" },
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Medium,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                }

                SessionStatusBadge(
                    status = session.status,
                )

                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(1.dp)
                        .background(MaterialTheme.colorScheme.outlineVariant),
                )

                SessionDetailField(
                    label = "会话 ID",
                    value = session.id.ifBlank { "未提供" },
                    monospace = true,
                )

                SessionDetailField(
                    label = "所属节点",
                    value = session.nodeName.ifBlank { "未命名节点" },
                )

                SessionDetailField(
                    label = "执行环境",
                    value = session.harness.ifBlank { "未指定" },
                )

                SessionDetailField(
                    label = "会话状态",
                    value = sessionStatusLabel(session.status),
                )

                SessionDetailField(
                    label = "最后更新时间",
                    value = formatSessionTime(
                        raw = session.updatedAt,
                        instant = updatedInstant,
                        includeSeconds = true,
                    ),
                )

                Text(
                    text = "长按会话信息可选择并复制。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        confirmButton = {
            TextButton(
                onClick = onDismiss,
            ) {
                Text("关闭")
            }
        },
    )
}

@Composable
private fun SessionDetailField(
    label: String,
    value: String,
    monospace: Boolean = false,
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
                fontFamily = if (monospace) {
                    FontFamily.Monospace
                } else {
                    FontFamily.Default
                },
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
    }
}

private data class SessionRowData(
    val session: SessionSummary,
    val updatedInstant: Instant?,
)

private fun sessionStatusLabel(status: String): String {
    return when (status.trim().lowercase(Locale.ROOT)) {
        "running" -> "运行中"
        "active" -> "活跃"
        "executing",
        "in_progress",
        -> "执行中"

        "pending" -> "待处理"
        "waiting" -> "等待中"
        "queued" -> "排队中"
        "idle" -> "空闲"
        "paused" -> "已暂停"
        "awaiting_approval" -> "等待审批"
        "waiting_for_input" -> "等待输入"

        "completed",
        "finished",
        -> "已完成"

        "succeeded",
        "success",
        -> "成功"

        "failed" -> "失败"
        "error" -> "出错"
        "interrupted" -> "已中断"
        "stopped" -> "已停止"

        "cancelled",
        "canceled",
        -> "已取消"

        "closed" -> "已关闭"
        "archived" -> "已归档"
        "disconnected" -> "已断开"
        "connecting" -> "连接中"
        "connected" -> "已连接"
        "unknown",
        "",
        -> "未知"

        else -> status.trim()
    }
}

private val sessionTimeFormatter: DateTimeFormatter =
    DateTimeFormatter.ofPattern(
        "yyyy-MM-dd HH:mm",
        Locale.CHINA,
    )

private val sessionDetailTimeFormatter: DateTimeFormatter =
    DateTimeFormatter.ofPattern(
        "yyyy-MM-dd HH:mm:ss",
        Locale.CHINA,
    )

private fun parseSessionInstant(raw: String): Instant? {
    val value = raw.trim()
    if (value.isEmpty()) return null

    return runCatching {
        Instant.parse(value)
    }.getOrNull()
}

private fun formatSessionTime(
    raw: String,
    instant: Instant?,
    includeSeconds: Boolean = false,
): String {
    if (instant == null) {
        return raw.trim().ifBlank { "时间未知" }
    }

    val formatter = if (includeSeconds) {
        sessionDetailTimeFormatter
    } else {
        sessionTimeFormatter
    }

    return runCatching {
        formatter
            .withZone(ZoneId.systemDefault())
            .format(instant)
    }.getOrElse {
        raw.trim().ifBlank { "时间未知" }
    }
}