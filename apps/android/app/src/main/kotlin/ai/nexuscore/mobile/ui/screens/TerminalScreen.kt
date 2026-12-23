package ai.nexuscore.mobile.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.nexuscore.mobile.core.models.LocalEngineStatus
import ai.nexuscore.mobile.core.models.LocalRuntimeState
import ai.nexuscore.mobile.core.models.NodeConnectionState
import ai.nexuscore.mobile.core.models.NodePairStatus
import ai.nexuscore.mobile.core.models.NodeRole
import ai.nexuscore.mobile.core.models.RuntimeMode
import ai.nexuscore.mobile.core.models.SavedNodePeer
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState

private val TerminalBackground = Color(0xFF15191F)
private val TerminalForeground = Color(0xFFE3E8EF)
private val TerminalSecondary = Color(0xFFABB5C3)
private val TerminalAccent = Color(0xFF91D6B3)
private val TerminalWarning = Color(0xFFE8C481)

@Suppress("UNUSED_PARAMETER")
@Composable
fun TerminalScreen(
    state: AppUiState,
    actions: AppActions,
) {
    val isRemoteMode = state.runtimeMode == RuntimeMode.REMOTE_DESKTOP ||
        state.runtimeMode == RuntimeMode.REMOTE_SERVER

    val selectedPeer = if (isRemoteMode) {
        state.peers.firstOrNull { it.id == state.selectedNodeId }
    } else {
        null
    }

    val nodeConnected = selectedPeer != null &&
        selectedPeer.trustStatus == NodePairStatus.APPROVED &&
        selectedPeer.connectionState == NodeConnectionState.CONNECTED

    val targetName = when (state.runtimeMode) {
        RuntimeMode.UNSELECTED -> "未选择运行方式"
        RuntimeMode.LOCAL_PROOT -> "本机 PRoot"
        RuntimeMode.REMOTE_DESKTOP -> selectedPeer?.displayName ?: "未选择电脑"
        RuntimeMode.REMOTE_SERVER -> selectedPeer?.displayName ?: "未选择服务器"
    }

    val localRuntime = state.localRuntimeState
    val localEngineRunning = localRuntime.engineStatus == LocalEngineStatus.RUNNING

    val connectionLabel = when {
        state.runtimeMode == RuntimeMode.UNSELECTED -> "未配置 / Unset"
        state.runtimeMode == RuntimeMode.LOCAL_PROOT -> localRuntime.engineStatus.terminalEngineLabel()
        selectedPeer == null -> "未连接 / Disconnected"
        selectedPeer.trustStatus != NodePairStatus.APPROVED ->
            selectedPeer.trustStatus.terminalTrustLabel()
        else -> selectedPeer.connectionState.terminalConnectionLabel()
    }

    val unavailableReason = terminalUnavailableReason(
        mode = state.runtimeMode,
        peer = selectedPeer,
        localRuntime = localRuntime,
    )

    val terminalOutput = state.terminalOutputLines.joinToString("\n")
    val isLocalMode = state.runtimeMode == RuntimeMode.LOCAL_PROOT
    val terminalReady = (isLocalMode && localEngineRunning) || nodeConnected
    val statusDotActive = if (isLocalMode) localEngineRunning else nodeConnected
    val commandRunning = state.terminalRunning

    // 命令草稿只保存在当前页面内存中，不持久化，不记录日志。
    // 切换运行方式、目标节点或连接地址时立即隔离草稿。
    var draft by remember(
        state.runtimeMode,
        state.selectedNodeId,
        selectedPeer?.endpoint,
    ) {
        mutableStateOf(TextFieldValue(""))
    }

    var showNodeDetails by remember(state.runtimeMode, state.selectedNodeId) {
        mutableStateOf(false)
    }

    val focusManager = LocalFocusManager.current
    val focusRequester = remember { FocusRequester() }

    val canExecute = terminalReady &&
        !commandRunning &&
        draft.text.isNotBlank()

    val executeCommand: () -> Unit = {
        if (canExecute) {
            val cmd = draft.text.trim()
            focusManager.clearFocus()
            actions.onExecuteTerminalCommand(cmd)
            draft = TextFieldValue("")
        }
    }

    if (showNodeDetails && selectedPeer != null) {
        TerminalNodeDetailsDialog(
            peer = selectedPeer,
            onDismiss = { showNodeDetails = false },
        )
    }

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .imePadding()
            .padding(horizontal = 16.dp, vertical = 12.dp),
    ) {
        val compactLayout = !constraints.hasBoundedHeight || maxHeight < 400.dp
        val pageScrollState = rememberScrollState()

        Column(
            modifier = Modifier
                .fillMaxSize()
                .then(
                    if (compactLayout) {
                        Modifier.verticalScroll(pageScrollState)
                    } else {
                        Modifier
                    },
                ),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            TerminalHeader(
                targetName = targetName,
                connectionLabel = connectionLabel,
                nodeConnected = statusDotActive,
                hasNodeDetails = selectedPeer != null,
                onShowDetails = { showNodeDetails = true },
            )

            if (isLocalMode) {
                LocalEngineStatusStrip(
                    runtime = localRuntime,
                    onStart = actions::onStartLocalEngine,
                    onStop = actions::onStopLocalEngine,
                    onRefreshProbe = actions::onRefreshLocalProbe,
                )
            }

            TerminalOutputPanel(
                output = terminalOutput,
                terminalReady = terminalReady,
                emptyMessage = unavailableReason,
                modifier = if (compactLayout) {
                    Modifier
                        .fillMaxWidth()
                        .height(210.dp)
                } else {
                    Modifier
                        .fillMaxWidth()
                        .weight(1f)
                },
            )

            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = if (terminalReady) "命令输入" else "命令草稿",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.Medium,
                    )

                    TextButton(
                        onClick = { draft = TextFieldValue("") },
                        enabled = draft.text.isNotEmpty(),
                        contentPadding = PaddingValues(
                            horizontal = 8.dp,
                            vertical = 4.dp,
                        ),
                    ) {
                        Text("清空草稿")
                    }
                }

                OutlinedTextField(
                    value = draft,
                    onValueChange = { next ->
                        // 单行编辑，不允许粘贴换行后隐式提交多条命令。
                        draft = next.copy(
                            text = next.text
                                .replace('\r', ' ')
                                .replace('\n', ' '),
                        )
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .focusRequester(focusRequester),
                    placeholder = {
                        Text(
                            text = if (terminalReady) {
                                "输入命令"
                            } else {
                                "可编辑草稿，暂不可执行"
                            },
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    },
                    textStyle = MaterialTheme.typography.bodyMedium.copy(
                        fontFamily = FontFamily.Monospace,
                        fontSize = 14.sp,
                    ),
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(
                        autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Text,
                        imeAction = ImeAction.Done,
                    ),
                    keyboardActions = KeyboardActions(
                        onDone = {
                            // 收起键盘，不通过回车隐式执行命令。
                            focusManager.clearFocus()
                        },
                    ),
                    shape = RoundedCornerShape(10.dp),
                )

                TerminalEditingToolbar(
                    value = draft,
                    onValueChange = { next ->
                        draft = next
                        focusRequester.requestFocus()
                    },
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        text = when {
                            commandRunning -> "命令执行中… / Running"
                            isLocalMode && localEngineRunning -> "本地 PRoot 运行中（cwd: ${state.terminalCwd.ifEmpty { "/root" }}） / Local PRoot running"
                            isLocalMode -> "本地引擎未运行（${localRuntime.engineStatus.terminalEngineLabel()}），请先在上方或设置页启动 / Engine stopped"
                            !nodeConnected -> "需先连接可信远程节点 / Connect a trusted node first"
                            else -> "权限档位：${state.cliPermissionPreset.label}（远端需 terminal:exec scope）"
                        },
                        modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )

                    TextButton(onClick = actions::onClearTerminalOutput) {
                        Text("清屏 / Clear")
                    }

                    if (commandRunning) {
                        OutlinedButton(
                            onClick = actions::onCancelTerminalCommand,
                        ) {
                            Text("取消 / Cancel")
                        }
                    } else {
                        Button(
                            onClick = executeCommand,
                            enabled = canExecute,
                            modifier = Modifier.widthIn(min = 88.dp),
                        ) {
                            Text("执行 / Run")
                        }
                    }
                }

                Text(
                    text = "草稿仅保留在当前页面，切换节点或离开页面后可能清空。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun TerminalHeader(
    targetName: String,
    connectionLabel: String,
    nodeConnected: Boolean,
    hasNodeDetails: Boolean,
    onShowDetails: () -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Text(
                text = "终端",
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.SemiBold,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier
                        .size(8.dp)
                        .background(
                            color = if (nodeConnected) {
                                MaterialTheme.colorScheme.primary
                            } else {
                                MaterialTheme.colorScheme.outline
                            },
                            shape = CircleShape,
                        ),
                )

                Spacer(modifier = Modifier.width(8.dp))

                Text(
                    text = targetName,
                    modifier = Modifier.weight(1f, fill = false),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )

                Spacer(modifier = Modifier.width(8.dp))

                Text(
                    text = connectionLabel,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (nodeConnected) {
                        MaterialTheme.colorScheme.primary
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                    maxLines = 1,
                )
            }
        }

        if (hasNodeDetails) {
            TextButton(onClick = onShowDetails) {
                Text("节点详情")
            }
        }
    }
}

@Composable
private fun TerminalOutputPanel(
    output: String,
    terminalReady: Boolean,
    emptyMessage: String,
    modifier: Modifier = Modifier,
) {
    val outputScrollState = rememberScrollState()

    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(12.dp),
        color = TerminalBackground,
        contentColor = TerminalForeground,
    ) {
        Column(
            modifier = Modifier.fillMaxSize(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Color(0xFF20262E))
                    .padding(horizontal = 14.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = ">_",
                    fontFamily = FontFamily.Monospace,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.Bold,
                    color = TerminalAccent,
                )

                Text(
                    text = "终端输出",
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.labelLarge,
                    color = TerminalForeground,
                )

                Text(
                    text = if (terminalReady) "会话已建立" else "未建立会话",
                    style = MaterialTheme.typography.labelSmall,
                    color = if (terminalReady) {
                        TerminalAccent
                    } else {
                        TerminalSecondary
                    },
                )
            }

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .verticalScroll(outputScrollState)
                    .padding(16.dp),
            ) {
                if (output.isNotEmpty()) {
                    SelectionContainer {
                        Text(
                            text = output,
                            modifier = Modifier.fillMaxWidth(),
                            fontFamily = FontFamily.Monospace,
                            fontSize = 14.sp,
                            lineHeight = 21.sp,
                            color = TerminalForeground,
                            softWrap = true,
                        )
                    }
                } else {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = if (terminalReady) {
                                "暂无输出"
                            } else {
                                "终端暂不可用"
                            },
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Medium,
                            color = if (terminalReady) {
                                TerminalForeground
                            } else {
                                TerminalWarning
                            },
                        )

                        Text(
                            text = if (terminalReady) {
                                "执行命令后，结果将在这里显示。"
                            } else {
                                emptyMessage
                            },
                            fontSize = 14.sp,
                            lineHeight = 22.sp,
                            color = TerminalSecondary,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun TerminalEditingToolbar(
    value: TextFieldValue,
    onValueChange: (TextFieldValue) -> Unit,
) {
    val scrollState = rememberScrollState()

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(scrollState),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        TerminalEditingKey(
            label = "行首",
            enabled = value.selection != TextRange(0),
            onClick = {
                onValueChange(
                    value.copy(
                        selection = TextRange(0),
                        composition = null,
                    ),
                )
            },
        )

        TerminalEditingKey(
            label = "←",
            enabled = value.selection.max > 0,
            onClick = {
                val selection = value.selection
                val position = when {
                    !selection.collapsed -> selection.min
                    selection.start > 0 -> Character.offsetByCodePoints(
                        value.text,
                        selection.start,
                        -1,
                    )
                    else -> 0
                }

                onValueChange(
                    value.copy(
                        selection = TextRange(position),
                        composition = null,
                    ),
                )
            },
        )

        TerminalEditingKey(
            label = "→",
            enabled = value.selection.min < value.text.length,
            onClick = {
                val selection = value.selection
                val position = when {
                    !selection.collapsed -> selection.max
                    selection.end < value.text.length -> Character.offsetByCodePoints(
                        value.text,
                        selection.end,
                        1,
                    )
                    else -> value.text.length
                }

                onValueChange(
                    value.copy(
                        selection = TextRange(position),
                        composition = null,
                    ),
                )
            },
        )

        TerminalEditingKey(
            label = "行尾",
            enabled = value.selection != TextRange(value.text.length),
            onClick = {
                onValueChange(
                    value.copy(
                        selection = TextRange(value.text.length),
                        composition = null,
                    ),
                )
            },
        )

        val symbols = remember {
            listOf("/", "-", "_", ".", "~", "|", "&", "=", ":", "'", "\"", "*")
        }

        symbols.forEach { symbol ->
            TerminalEditingKey(
                label = symbol,
                onClick = {
                    onValueChange(value.insertTerminalText(symbol))
                },
            )
        }
    }
}

@Composable
private fun TerminalEditingKey(
    label: String,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        modifier = Modifier.widthIn(min = 48.dp),
        shape = RoundedCornerShape(8.dp),
        contentPadding = PaddingValues(
            horizontal = 12.dp,
            vertical = 8.dp,
        ),
    ) {
        Text(
            text = label,
            fontFamily = FontFamily.Monospace,
            fontSize = 14.sp,
            maxLines = 1,
        )
    }
}

@Composable
private fun TerminalNodeDetailsDialog(
    peer: SavedNodePeer,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text("节点详情")
        },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                TerminalDetailItem(
                    label = "节点名称",
                    value = peer.displayName,
                )

                TerminalDetailItem(
                    label = "节点类型",
                    value = when (peer.role) {
                        NodeRole.DESKTOP -> "电脑"
                        NodeRole.SERVER -> "服务器"
                        NodeRole.MOBILE -> "移动设备"
                    },
                )

                TerminalDetailItem(
                    label = "节点 ID",
                    value = peer.nodeId,
                    monospace = true,
                )

                TerminalDetailItem(
                    label = "连接地址",
                    value = peer.endpoint,
                    monospace = true,
                )

                TerminalDetailItem(
                    label = "传输加密",
                    value = if (peer.tls) "已启用 TLS" else "未启用 TLS",
                )

                TerminalDetailItem(
                    label = "配对状态",
                    value = peer.trustStatus.terminalTrustLabel(),
                )

                TerminalDetailItem(
                    label = "连接状态",
                    value = peer.connectionState.terminalConnectionLabel(),
                )

                if (peer.reconnectAttempt > 0) {
                    TerminalDetailItem(
                        label = "重连次数",
                        value = "第 ${peer.reconnectAttempt} 次",
                    )
                }

                peer.lastSeenAt?.takeIf { it.isNotBlank() }?.let { lastSeen ->
                    TerminalDetailItem(
                        label = "最近在线",
                        value = lastSeen,
                    )
                }

                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(8.dp),
                    color = MaterialTheme.colorScheme.surfaceVariant,
                ) {
                    Text(
                        text = "节点配对及连接成功不代表已获得终端执行权限，也不会自动授予手机操控权限。",
                        modifier = Modifier.padding(12.dp),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) {
                Text("关闭")
            }
        },
    )
}

@Composable
private fun TerminalDetailItem(
    label: String,
    value: String,
    monospace: Boolean = false,
) {
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        SelectionContainer {
            Text(
                text = value.ifBlank { "暂无信息" },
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

private fun TextFieldValue.insertTerminalText(
    inserted: String,
): TextFieldValue {
    val start = selection.min.coerceIn(0, text.length)
    val end = selection.max.coerceIn(start, text.length)
    val nextText = text.replaceRange(start, end, inserted)

    return TextFieldValue(
        text = nextText,
        selection = TextRange(start + inserted.length),
    )
}

private fun terminalUnavailableReason(
    mode: RuntimeMode,
    peer: SavedNodePeer?,
    localRuntime: LocalRuntimeState,
): String {
    return when (mode) {
        RuntimeMode.UNSELECTED -> {
            "请先选择运行方式，再前往节点页完成连接。 / Select a runtime mode first."
        }

        RuntimeMode.LOCAL_PROOT -> {
            buildString {
                append(localRuntime.engineMessage ?: localRuntime.engineStatus.terminalEngineLabel())
                localRuntime.probeReport.blockingReasonZh?.let {
                    if (!contains(it)) append("\n阻塞原因 / Blocker: $it")
                }
                append("\nrootfs: ${localRuntime.rootfs.installedVersion ?: "未安装"} · core: ${localRuntime.core.installedVersion ?: "未安装"}")
                append(" · proot: ${if (localRuntime.probeReport.prootBinaryDetected) "已检测到" else "未检测到"}")
                if (localRuntime.engineLogs.isNotEmpty()) {
                    append("\n最近日志 / Recent logs:\n")
                    append(localRuntime.engineLogs.takeLast(3).joinToString("\n"))
                }
            }
        }

        RuntimeMode.REMOTE_DESKTOP,
        RuntimeMode.REMOTE_SERVER,
        -> {
            when {
                peer == null -> {
                    "尚未选择远程节点，请前往节点页完成配对并选择目标节点。"
                }

                peer.trustStatus == NodePairStatus.PENDING -> {
                    "配对申请正在等待批准，请在目标节点上确认申请。"
                }

                peer.trustStatus == NodePairStatus.REJECTED -> {
                    "配对申请已被拒绝，请确认目标节点后重新申请。"
                }

                peer.trustStatus == NodePairStatus.EXPIRED -> {
                    "配对申请已过期，请前往节点页重新扫码配对。"
                }

                peer.trustStatus == NodePairStatus.REVOKED -> {
                    "节点信任关系已撤销，无法建立终端会话。"
                }

                peer.trustStatus == NodePairStatus.CANCELLED -> {
                    "配对申请已取消，请重新配对。"
                }

                peer.connectionState == NodeConnectionState.CONNECTING -> {
                    "正在连接目标节点，请稍候。"
                }

                peer.connectionState == NodeConnectionState.RECONNECTING -> {
                    "节点连接已中断，正在尝试重新连接。"
                }

                peer.connectionState == NodeConnectionState.RETRY_EXHAUSTED -> {
                    "自动重连次数已达上限，请前往节点页检查网络并手动重连。"
                }

                peer.connectionState == NodeConnectionState.UNTRUSTED -> {
                    "目标节点不受信任，请前往节点页检查配对状态。"
                }

                peer.connectionState == NodeConnectionState.DISCONNECTED -> {
                    "目标节点尚未连接，请前往节点页建立连接。"
                }

                else -> {
                    "节点已连接，可输入命令调用 terminal.exec RPC（默认配对无该权限，需节点主人显式授权）。"
                }
            }
        }
    }
}

@Composable
private fun LocalEngineStatusStrip(
    runtime: LocalRuntimeState,
    onStart: () -> Unit,
    onStop: () -> Unit,
    onRefreshProbe: () -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(10.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = "引擎：${runtime.engineStatus.terminalEngineLabel()}" +
                    (runtime.enginePid?.let { " · PID $it" } ?: "") +
                    (runtime.engineLastExitCode?.let { " · exit $it" } ?: ""),
                style = MaterialTheme.typography.labelLarge,
                color = MaterialTheme.colorScheme.onSurface,
            )
            Text(
                text = "rootfs ${runtime.rootfs.installedVersion ?: "未装"} / core ${runtime.core.installedVersion ?: "未装"} · " +
                    "proot ${if (runtime.probeReport.prootBinaryDetected) "已检测" else "缺失"} · " +
                    "解包 ${if (runtime.probeReport.rootfsExtracted) "是" else "否"}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (runtime.engineStatus == LocalEngineStatus.RUNNING) {
                    OutlinedButton(onClick = onStop, modifier = Modifier.weight(1f)) {
                        Text("停止 / Stop")
                    }
                } else {
                    Button(
                        onClick = onStart,
                        enabled = runtime.engineStatus != LocalEngineStatus.STARTING,
                        modifier = Modifier.weight(1f),
                    ) {
                        Text("启动 / Start")
                    }
                }
                OutlinedButton(onClick = onRefreshProbe, modifier = Modifier.weight(1f)) {
                    Text("重探 / Probe")
                }
            }
        }
    }
}

private fun LocalEngineStatus.terminalEngineLabel(): String = when (this) {
    LocalEngineStatus.NOT_INSTALLED -> "未安装 / Not installed"
    LocalEngineStatus.ENGINE_UNAVAILABLE -> "环境不可用 / Unavailable"
    LocalEngineStatus.STOPPED -> "已停止 / Stopped"
    LocalEngineStatus.STARTING -> "启动中 / Starting"
    LocalEngineStatus.RUNNING -> "运行中 / Running"
    LocalEngineStatus.STOPPING -> "停止中 / Stopping"
    LocalEngineStatus.FAILED -> "启动失败 / Failed"
}

private fun NodeConnectionState.terminalConnectionLabel(): String {
    return when (this) {
        NodeConnectionState.DISCONNECTED -> "未连接"
        NodeConnectionState.CONNECTING -> "连接中"
        NodeConnectionState.RECONNECTING -> "重连中"
        NodeConnectionState.CONNECTED -> "已连接"
        NodeConnectionState.RETRY_EXHAUSTED -> "重连失败"
        NodeConnectionState.UNTRUSTED -> "不受信任"
    }
}

private fun NodePairStatus.terminalTrustLabel(): String {
    return when (this) {
        NodePairStatus.PENDING -> "待批准"
        NodePairStatus.APPROVED -> "已配对"
        NodePairStatus.REJECTED -> "已拒绝"
        NodePairStatus.EXPIRED -> "已过期"
        NodePairStatus.REVOKED -> "已撤销"
        NodePairStatus.CANCELLED -> "已取消"
    }
}