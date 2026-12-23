package ai.nexuscore.mobile.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.nexuscore.mobile.core.models.NodeCapabilities
import ai.nexuscore.mobile.core.models.NodeConnectUri
import ai.nexuscore.mobile.core.models.NodeConnectionState
import ai.nexuscore.mobile.core.models.NodePairStatus
import ai.nexuscore.mobile.core.models.NodeRole
import ai.nexuscore.mobile.core.models.RuntimeMode
import ai.nexuscore.mobile.core.models.SavedNodePeer
import ai.nexuscore.mobile.ui.components.QrScannerPanel
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState

/**
 * 节点管理页。
 *
 * 功能：
 * - 展示本机身份（节点名称、可复制节点 ID、当前运行模式）；
 * - 扫码配对入口（CameraX 扫码界面挂载点预留，当前支持粘贴或深链拉起 nexuscore://pair?...）；
 * - 手动添加节点（校验地址格式、端口 1..65535 与可选 TLS）；
 * - 已保存节点列表、搜索、设为目标执行节点、连接/重连、查看详情与二次确认撤销信任。
 *
 * 诚实原则：所有状态以 AppUiState 为准，不伪造已连接或已批准状态。
 */
@Composable
fun NodesScreen(
    state: AppUiState,
    actions: AppActions,
    modifier: Modifier = Modifier,
) {
    val focusManager = LocalFocusManager.current

    var qrInput by rememberSaveable { mutableStateOf("") }
    var qrError by rememberSaveable { mutableStateOf<String?>(null) }
    var showQrScanner by rememberSaveable { mutableStateOf(false) }

    var nodeName by rememberSaveable { mutableStateOf("") }
    var address by rememberSaveable { mutableStateOf("") }
    var portText by rememberSaveable { mutableStateOf("43110") }
    var useTls by rememberSaveable { mutableStateOf(false) }
    var manualError by rememberSaveable { mutableStateOf<String?>(null) }

    var peerQuery by rememberSaveable { mutableStateOf("") }
    var detailPeerId by rememberSaveable { mutableStateOf<String?>(null) }
    var revokeTargetPeerId by rememberSaveable { mutableStateOf<String?>(null) }

    val filteredPeers = remember(state.peers, peerQuery) {
        val query = peerQuery.trim()
        if (query.isEmpty()) {
            state.peers
        } else {
            state.peers.filter { peer ->
                peer.displayName.contains(query, ignoreCase = true) ||
                    peer.nodeId.contains(query, ignoreCase = true) ||
                    peer.address.contains(query, ignoreCase = true) ||
                    peer.endpoint.contains(query, ignoreCase = true) ||
                    nodeRoleLabel(peer.role).contains(query, ignoreCase = true)
            }
        }
    }

    val detailPeer = state.peers.firstOrNull { it.id == detailPeerId }
    val revokeTargetPeer = state.peers.firstOrNull { it.id == revokeTargetPeerId }

    val submitQr: () -> Unit = {
        val raw = qrInput.trim()
        if (raw.isEmpty()) {
            qrError = "请输入或粘贴 nexuscore://pair?... 配对地址。"
        } else {
            val parseResult = runCatching { NodeConnectUri.parse(raw) }
            parseResult
                .onSuccess {
                    qrError = null
                    focusManager.clearFocus()
                    actions.onQrUriScanned(raw)
                    qrInput = ""
                }
                .onFailure { err ->
                    qrError = err.message ?: "二维码地址格式无效。"
                }
        }
    }

    val submitManualNode: () -> Unit = {
        val trimmedAddress = address.trim()
        val parsedPort = portText.trim().toIntOrNull()
        when {
            trimmedAddress.isEmpty() -> {
                manualError = "请输入节点域名或 IP 地址。"
            }
            !NodeConnectUri.isValidHost(trimmedAddress) -> {
                manualError = "地址格式无效：请填写 IPv4、IPv6 或域名，不要包含 http://、路径或空格。"
            }
            parsedPort == null || parsedPort !in 1..65535 -> {
                manualError = "端口号须为 1..65535 之间的整数。"
            }
            else -> {
                manualError = null
                focusManager.clearFocus()
                actions.onAddManualNode(
                    displayName = nodeName.trim(),
                    address = trimmedAddress,
                    port = parsedPort,
                    tls = useTls,
                )
                nodeName = ""
                address = ""
                portText = "43110"
                useTls = false
            }
        }
    }

    LazyColumn(
        modifier = modifier
            .fillMaxSize()
            .imePadding(),
        contentPadding = PaddingValues(start = 16.dp, top = 16.dp, end = 16.dp, bottom = 28.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item(key = "nodes_header") {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = "节点",
                        style = MaterialTheme.typography.headlineSmall,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant,
                    ) {
                        Text(
                            text = "已保存 ${state.peers.size}",
                            modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp),
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                Text(
                    text = "当前模式：${runtimeModeSummary(state.runtimeMode)}",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        item(key = "local_identity") {
            OutlinedCard(modifier = Modifier.fillMaxWidth()) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = "本机身份",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        text = "节点名称：${state.localDisplayName.ifBlank { "Android 节点" }}",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Text(
                        text = "节点 ID（点击可复制）：",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    SelectionContainer {
                        Text(
                            text = state.localNodeId.ifBlank { "尚未生成" },
                            style = MaterialTheme.typography.bodySmall,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                    if (
                        state.runtimeMode == RuntimeMode.REMOTE_DESKTOP ||
                        state.runtimeMode == RuntimeMode.REMOTE_SERVER
                    ) {
                        Text(
                            text = "远程模式下不会下载 PRoot 系统包或本地核心。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }

        item(key = "qr_pair_card") {
            OutlinedCard(modifier = Modifier.fillMaxWidth()) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "扫码配对 / QR Pairing",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        text = "支持 CameraX 离线二维码扫描（无摄像头或拒绝权限会明确提示），也可粘贴或深链打开 nexuscore://pair?... 地址。\nOffline CameraX QR scanning supported, with manual URI fallback.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (showQrScanner) {
                        QrScannerPanel(
                            onValidQrScanned = { raw ->
                                showQrScanner = false
                                qrError = null
                                focusManager.clearFocus()
                                actions.onQrUriScanned(raw)
                            },
                            onClose = { showQrScanner = false },
                        )
                    } else {
                        Button(
                            onClick = { showQrScanner = true },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text("打开相机扫码 / Open Camera Scanner")
                        }
                    }
                    OutlinedTextField(
                        value = qrInput,
                        onValueChange = {
                            qrInput = it
                            if (qrError != null) qrError = null
                        },
                        label = { Text("配对 URI") },
                        placeholder = { Text("nexuscore://pair?v=1&...") },
                        isError = qrError != null,
                        supportingText = qrError?.let { msg -> { Text(msg) } },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        trailingIcon = if (qrInput.isNotEmpty()) {
                            {
                                TextButton(onClick = {
                                    qrInput = ""
                                    qrError = null
                                }) {
                                    Text("清空")
                                }
                            }
                        } else {
                            null
                        },
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                        keyboardActions = KeyboardActions(onDone = { submitQr() }),
                    )
                    Button(
                        onClick = submitQr,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("解析并发起配对申请")
                    }
                    state.lastScannedQrUri?.takeIf { it.isNotBlank() }?.let { lastUri ->
                        val parsedLast = runCatching { NodeConnectUri.parse(lastUri) }.getOrNull()
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(8.dp),
                            color = MaterialTheme.colorScheme.surfaceVariant,
                        ) {
                            Text(
                                text = if (parsedLast != null) {
                                    "最近解析：${parsedLast.displayName}（${parsedLast.endpoint}），请在对方节点确认批准。"
                                } else {
                                    "最近已提交配对请求，请在对方节点确认批准。"
                                },
                                modifier = Modifier.padding(10.dp),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    Text(
                        text = "首次配对需由桌面端或服务器主动批准；长期配对信任不会自动开启手机操控权限。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        item(key = "manual_add_card") {
            OutlinedCard(modifier = Modifier.fillMaxWidth()) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "手动添加节点",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                    )
                    OutlinedTextField(
                        value = nodeName,
                        onValueChange = { nodeName = it },
                        label = { Text("节点名称（可选）") },
                        placeholder = { Text("例如：家用电脑 / 自建服务器") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                    )
                    OutlinedTextField(
                        value = address,
                        onValueChange = {
                            address = it
                            if (manualError != null) manualError = null
                        },
                        label = { Text("地址 / IP / 域名") },
                        placeholder = { Text("192.168.1.10 或 node.example.com") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        OutlinedTextField(
                            value = portText,
                            onValueChange = {
                                portText = it.filter { ch -> ch.isDigit() }.take(5)
                                if (manualError != null) manualError = null
                            },
                            label = { Text("端口") },
                            singleLine = true,
                            modifier = Modifier.weight(1f),
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Number,
                                imeAction = ImeAction.Done,
                            ),
                            keyboardActions = KeyboardActions(onDone = { submitManualNode() }),
                        )
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text("TLS", style = MaterialTheme.typography.bodyMedium)
                            Switch(checked = useTls, onCheckedChange = { useTls = it })
                        }
                    }
                    manualError?.let { msg ->
                        Text(
                            text = msg,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                    Button(
                        onClick = submitManualNode,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("添加节点")
                    }
                    Text(
                        text = "手动添加后初始状态为“待审批 / 未连接”，不会假装已连接。请使用对方节点生成的邀请二维码完成首次信任批准。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        item(key = "peers_section_header") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "已保存节点（${state.peers.size}）",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                if (state.peers.size > 1) {
                    OutlinedTextField(
                        value = peerQuery,
                        onValueChange = { peerQuery = it },
                        label = { Text("筛选节点") },
                        placeholder = { Text("名称、ID 或地址") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        trailingIcon = if (peerQuery.isNotEmpty()) {
                            {
                                TextButton(onClick = { peerQuery = "" }) { Text("清空") }
                            }
                        } else {
                            null
                        },
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                        keyboardActions = KeyboardActions(onSearch = { focusManager.clearFocus() }),
                    )
                }
            }
        }

        when {
            state.peers.isEmpty() -> {
                item(key = "peers_empty") {
                    OutlinedCard(modifier = Modifier.fillMaxWidth()) {
                        Column(
                            modifier = Modifier.padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                text = "尚未保存任何节点",
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.Medium,
                            )
                            Text(
                                text = "请先扫描电脑或服务器端的配对二维码，或手动添加自建节点。",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }

            filteredPeers.isEmpty() -> {
                item(key = "peers_no_match") {
                    OutlinedCard(modifier = Modifier.fillMaxWidth()) {
                        Column(
                            modifier = Modifier.padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = "没有匹配的节点",
                                style = MaterialTheme.typography.titleSmall,
                            )
                            TextButton(onClick = { peerQuery = "" }) {
                                Text("清空筛选")
                            }
                        }
                    }
                }
            }

            else -> {
                items(items = filteredPeers, key = { it.id }) { peer ->
                    SavedNodeCard(
                        peer = peer,
                        isSelected = state.selectedNodeId == peer.id,
                        onReconnect = { actions.onReconnectNode(peer.id) },
                        onSelect = { actions.onSelectExecutionNode(peer.id) },
                        onShowDetail = { detailPeerId = peer.id },
                        onRequestRevoke = { revokeTargetPeerId = peer.id },
                    )
                }
            }
        }
    }

    detailPeer?.let { peer ->
        NodeDetailDialog(
            peer = peer,
            isSelected = state.selectedNodeId == peer.id,
            onDismiss = { detailPeerId = null },
        )
    }

    revokeTargetPeer?.let { peer ->
        AlertDialog(
            onDismissRequest = { revokeTargetPeerId = null },
            title = { Text("撤销节点信任？") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("确定撤销「${peer.displayName}」的本地配对信任吗？")
                    Text(
                        text = "撤销后将清除本机保存的设备凭据、断开 WebSocket 连接，并立即停止任何由该节点发起的手机操控会话。如需恢复连接，必须重新扫码配对并再次批准。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        revokeTargetPeerId = null
                        actions.onRevokeLocalNodeTrust(peer.id)
                    },
                ) {
                    Text(
                        text = "确认撤销",
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { revokeTargetPeerId = null }) {
                    Text("取消")
                }
            },
        )
    }
}

@Composable
private fun SavedNodeCard(
    peer: SavedNodePeer,
    isSelected: Boolean,
    onReconnect: () -> Unit,
    onSelect: () -> Unit,
    onShowDetail: () -> Unit,
    onRequestRevoke: () -> Unit,
) {
    val isRevoked = peer.trustStatus == NodePairStatus.REVOKED

    OutlinedCard(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "${peer.displayName}（${nodeRoleLabel(peer.role)}）",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = peer.endpoint,
                        style = MaterialTheme.typography.bodySmall,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (isSelected) {
                    Surface(
                        shape = RoundedCornerShape(6.dp),
                        color = MaterialTheme.colorScheme.primaryContainer,
                    ) {
                        Text(
                            text = "当前目标",
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onPrimaryContainer,
                        )
                    }
                }
            }

            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StatusPill(
                    text = "信任：${pairTrustLabel(peer.trustStatus)}",
                    isError = peer.trustStatus == NodePairStatus.REVOKED ||
                        peer.trustStatus == NodePairStatus.REJECTED,
                )
                StatusPill(
                    text = "连接：${connectionStatusSummary(peer.connectionState)}",
                    isError = peer.connectionState == NodeConnectionState.RETRY_EXHAUSTED ||
                        peer.connectionState == NodeConnectionState.UNTRUSTED,
                )
            }

            Text(
                text = "重试次数：${peer.reconnectAttempt}" +
                    (peer.lastSeenAt?.takeIf { it.isNotBlank() }?.let { " · 最近在线：$it" }.orEmpty()),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            peer.lastError?.takeIf { it.isNotBlank() }?.let { err ->
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(8.dp),
                    color = MaterialTheme.colorScheme.errorContainer,
                ) {
                    Text(
                        text = "原因：$err",
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onErrorContainer,
                    )
                }
            }

            HorizontalDivider()

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Button(
                    onClick = onReconnect,
                    enabled = !isRevoked,
                    modifier = Modifier.weight(1f),
                ) {
                    Text(if (isRevoked) "需重新配对" else "连接/重连")
                }
                OutlinedButton(
                    onClick = onSelect,
                    enabled = !isSelected,
                    modifier = Modifier.weight(1f),
                ) {
                    Text(if (isSelected) "已设为目标" else "设为目标")
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedButton(
                    onClick = onShowDetail,
                    modifier = Modifier.weight(1f),
                ) {
                    Text("节点详情")
                }
                OutlinedButton(
                    onClick = onRequestRevoke,
                    enabled = !isRevoked,
                    modifier = Modifier.weight(1f),
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = if (isRevoked) {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        } else {
                            MaterialTheme.colorScheme.error
                        },
                    ),
                ) {
                    Text(if (isRevoked) "已撤销信任" else "撤销信任")
                }
            }
        }
    }
}

@Composable
private fun NodeDetailDialog(
    peer: SavedNodePeer,
    isSelected: Boolean,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(peer.displayName) },
        text = {
            SelectionContainer {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    NodeDetailRow("角色", nodeRoleLabel(peer.role))
                    NodeDetailRow("节点 ID", peer.nodeId)
                    NodeDetailRow("记录 ID", peer.id)
                    NodeDetailRow("HTTP 地址", peer.endpoint)
                    NodeDetailRow("WebSocket 地址", peer.wsEndpoint)
                    NodeDetailRow("TLS", if (peer.tls) "已启用" else "未启用")
                    NodeDetailRow("信任状态", pairTrustLabel(peer.trustStatus))
                    NodeDetailRow("连接状态", connectionStatusSummary(peer.connectionState))
                    NodeDetailRow("当前目标", if (isSelected) "是" else "否")
                    NodeDetailRow("重试次数", peer.reconnectAttempt.toString())
                    peer.credentialFingerprint?.takeIf { it.isNotBlank() }?.let {
                        NodeDetailRow("凭据指纹", it)
                    }
                    peer.lastSeenAt?.takeIf { it.isNotBlank() }?.let {
                        NodeDetailRow("最近在线", it)
                    }
                    peer.lastError?.takeIf { it.isNotBlank() }?.let {
                        NodeDetailRow("最近错误", it)
                    }
                    HorizontalDivider()
                    Text(
                        text = "节点声明能力",
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.Medium,
                    )
                    Text(
                        text = formatCapabilities(peer.capabilities),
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
private fun NodeDetailRow(label: String, value: String) {
    Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(
            text = value,
            style = MaterialTheme.typography.bodySmall,
            fontFamily = FontFamily.Monospace,
        )
    }
}

@Composable
private fun StatusPill(
    text: String,
    isError: Boolean,
) {
    Surface(
        shape = RoundedCornerShape(6.dp),
        color = if (isError) {
            MaterialTheme.colorScheme.errorContainer
        } else {
            MaterialTheme.colorScheme.surfaceVariant
        },
    ) {
        Text(
            text = text,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            style = MaterialTheme.typography.labelSmall,
            color = if (isError) {
                MaterialTheme.colorScheme.onErrorContainer
            } else {
                MaterialTheme.colorScheme.onSurfaceVariant
            },
        )
    }
}

private fun runtimeModeSummary(mode: RuntimeMode): String = when (mode) {
    RuntimeMode.UNSELECTED -> "未选择 / Unselected"
    RuntimeMode.REMOTE_DESKTOP -> "连接电脑（不下载 PRoot）/ Desktop"
    RuntimeMode.REMOTE_SERVER -> "连接服务器（不下载 PRoot）/ Server"
    RuntimeMode.LOCAL_PROOT -> "手机本地运行（阶段 2 骨架）/ Local PRoot"
}

private fun nodeRoleLabel(role: NodeRole): String = when (role) {
    NodeRole.DESKTOP -> "电脑"
    NodeRole.SERVER -> "服务器"
    NodeRole.MOBILE -> "手机"
}

private fun pairTrustLabel(status: NodePairStatus): String = when (status) {
    NodePairStatus.PENDING -> "待审批"
    NodePairStatus.APPROVED -> "已信任"
    NodePairStatus.REJECTED -> "已拒绝"
    NodePairStatus.EXPIRED -> "已过期"
    NodePairStatus.REVOKED -> "已撤销"
    NodePairStatus.CANCELLED -> "已取消"
}

private fun connectionStatusSummary(state: NodeConnectionState): String = when (state) {
    NodeConnectionState.DISCONNECTED -> "未连接"
    NodeConnectionState.CONNECTING -> "连接中"
    NodeConnectionState.RECONNECTING -> "重连中"
    NodeConnectionState.CONNECTED -> "已连接"
    NodeConnectionState.RETRY_EXHAUSTED -> "重试已耗尽"
    NodeConnectionState.UNTRUSTED -> "未受信任"
}

private fun formatCapabilities(capabilities: NodeCapabilities): String = buildList {
    if (capabilities.rpcV1) add("RPC v1")
    if (capabilities.eventsReplay) add("事件重放")
    if (capabilities.remoteSessions) add("远程会话")
    if (capabilities.phoneControlBridge) add("手机操控桥")
    if (capabilities.systemBridgeShizuku) add("Shizuku 桥")
    if (capabilities.systemBridgeAdb) add("ADB 桥")
    if (capabilities.prootRuntime) add("PRoot 本地运行")
    if (capabilities.fileTransfer) add("文件传输")
}.ifEmpty { listOf("无已声明能力") }.joinToString(" · ")
