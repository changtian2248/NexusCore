package ai.nexuscore.mobile.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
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
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import android.content.Intent
import ai.nexuscore.mobile.core.models.ExternalFolderMountState
import ai.nexuscore.mobile.core.models.RemoteFilePreview
import ai.nexuscore.mobile.core.models.FileEntryPlaceholder
import ai.nexuscore.mobile.core.models.NodeConnectionState
import ai.nexuscore.mobile.core.models.NodePairStatus
import ai.nexuscore.mobile.core.models.RuntimeMode
import ai.nexuscore.mobile.core.models.SavedNodePeer
import ai.nexuscore.mobile.core.models.UploadTransferPlaceholder
import ai.nexuscore.mobile.ui.state.AppActions
import ai.nexuscore.mobile.ui.state.AppUiState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale

/**
 * 文件页入口。
 *
 * 仅消费统一状态契约，不直接访问网络、设备凭据或远程文件系统。
 */
@Composable
fun FilesScreen(
    state: AppUiState,
    actions: AppActions,
) {
    FilesScreenContent(
        state = state,
        files = state.files,
        uploads = state.uploads,
        externalWorkspaceRevoked = state.externalWorkspaceRevoked,
        externalFolderMount = state.externalFolderMount,
        filePreview = state.filePreview,
        filesLoading = state.filesLoading,
        filesError = state.filesError,
        onUpload = { peer, uri, fileName, sizeBytes ->
            actions.onUploadFile(peer, uri.toString(), fileName, sizeBytes)
        },
        onRefresh = { path -> actions.onRefreshFiles(path) },
        onPreview = { path -> actions.onPreviewFile(path) },
        onDismissPreview = actions::onDismissFilePreview,
        onCreateDir = { path -> actions.onCreateDirectory(path) },
        onDelete = { path -> actions.onDeleteFile(path) },
        onRetryUpload = actions::onRetryUpload,
        onCancelUpload = actions::onCancelUpload,
        onMountExternalFolder = actions::onMountExternalFolder,
        onClearExternalFolder = actions::onClearExternalFolder,
    )
}

/**
 * 文件页展示层。
 *
 * files 为当前节点的文件列表，uploads 为上传记录。
 * onUpload 仅负责向上层提交用户明确选择并确认的文件。
 */
@Composable
fun FilesScreenContent(
    state: AppUiState,
    files: List<FileEntryPlaceholder>?,
    uploads: List<UploadTransferPlaceholder>?,
    modifier: Modifier = Modifier,
    externalWorkspaceRevoked: Boolean = state.externalWorkspaceRevoked,
    externalFolderMount: ExternalFolderMountState? = state.externalFolderMount,
    filePreview: RemoteFilePreview? = state.filePreview,
    filesLoading: Boolean = state.filesLoading,
    filesError: String? = state.filesError,
    onUpload: ((SavedNodePeer, Uri, String, Long) -> Unit)? = null,
    onRefresh: ((String) -> Unit)? = null,
    onPreview: ((String) -> Unit)? = null,
    onDismissPreview: (() -> Unit)? = null,
    onCreateDir: ((String) -> Unit)? = null,
    onDelete: ((String) -> Unit)? = null,
    onRetryUpload: ((String) -> Unit)? = null,
    onCancelUpload: ((String) -> Unit)? = null,
    onMountExternalFolder: ((String, String, Boolean) -> Unit)? = null,
    onClearExternalFolder: (() -> Unit)? = null,
) {
    val selectedPeer = state.peers.firstOrNull {
        it.id == state.selectedNodeId
    }

    key(
        state.runtimeMode,
        state.selectedNodeId,
        selectedPeer?.nodeId,
        selectedPeer?.endpoint,
    ) {
        FilesWorkspace(
            runtimeMode = state.runtimeMode,
            peer = selectedPeer,
            files = files,
            uploads = uploads,
            externalWorkspaceRevoked = externalWorkspaceRevoked,
            externalFolderMount = externalFolderMount,
            filePreview = filePreview,
            filesLoading = filesLoading,
            filesError = filesError,
            onUpload = onUpload,
            onRefresh = onRefresh,
            onPreview = onPreview,
            onDismissPreview = onDismissPreview,
            onCreateDir = onCreateDir,
            onDelete = onDelete,
            onRetryUpload = onRetryUpload,
            onCancelUpload = onCancelUpload,
            onMountExternalFolder = onMountExternalFolder,
            onClearExternalFolder = onClearExternalFolder,
            modifier = modifier,
        )
    }
}

@Composable
private fun FilesWorkspace(
    runtimeMode: RuntimeMode,
    peer: SavedNodePeer?,
    files: List<FileEntryPlaceholder>?,
    uploads: List<UploadTransferPlaceholder>?,
    externalWorkspaceRevoked: Boolean,
    externalFolderMount: ExternalFolderMountState?,
    filePreview: RemoteFilePreview?,
    filesLoading: Boolean,
    filesError: String?,
    onUpload: ((SavedNodePeer, Uri, String, Long) -> Unit)?,
    onRefresh: ((String) -> Unit)?,
    onPreview: ((String) -> Unit)?,
    onDismissPreview: (() -> Unit)?,
    onCreateDir: ((String) -> Unit)?,
    onDelete: ((String) -> Unit)?,
    onRetryUpload: ((String) -> Unit)?,
    onCancelUpload: ((String) -> Unit)?,
    onMountExternalFolder: ((String, String, Boolean) -> Unit)?,
    onClearExternalFolder: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val focusManager = LocalFocusManager.current

    var selectedTab by rememberSaveable { mutableStateOf(0) }
    var fileQuery by rememberSaveable { mutableStateOf("") }
    var uploadQuery by rememberSaveable { mutableStateOf("") }
    var fileFilter by rememberSaveable { mutableStateOf(0) }
    var uploadFilter by rememberSaveable { mutableStateOf(0) }
    var ascending by rememberSaveable { mutableStateOf(true) }
    var currentDirectory by rememberSaveable { mutableStateOf<String?>(null) }

    var selectedFile by remember {
        mutableStateOf<FileEntryPlaceholder?>(null)
    }
    var pendingUpload by remember {
        mutableStateOf<SelectedUpload?>(null)
    }
    var pickingFor by remember {
        mutableStateOf<SavedNodePeer?>(null)
    }
    var readingDocument by remember { mutableStateOf(false) }
    var uploadError by remember { mutableStateOf<String?>(null) }
    var showCreateDirDialog by remember { mutableStateOf(false) }
    var newDirName by remember { mutableStateOf("") }

    val folderTreePicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocumentTree(),
    ) { treeUri ->
        if (treeUri != null) {
            val granted = runCatching {
                context.contentResolver.takePersistableUriPermission(
                    treeUri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
                )
                true
            }.getOrElse {
                runCatching {
                    context.contentResolver.takePersistableUriPermission(
                        treeUri,
                        Intent.FLAG_GRANT_READ_URI_PERMISSION,
                    )
                    true
                }.getOrDefault(false)
            }
            val displayName = treeUri.lastPathSegment?.substringAfterLast(':')?.ifBlank { null }
                ?: "外部目录"
            onMountExternalFolder?.invoke(treeUri.toString(), displayName, granted)
        }
    }

    val fileListState = rememberLazyListState()
    val uploadListState = rememberLazyListState()

    val unavailableReason = fileAccessUnavailableReason(
        runtimeMode = runtimeMode,
        peer = peer,
    )

    val canUpload = unavailableReason == null &&
        peer != null &&
        onUpload != null

    val revokedDirectories = remember(files) {
        files.orEmpty()
            .filter { it.isDirectory && it.externalMountRevoked }
            .map { normalizeFilePath(it.path) }
            .filter { it.isNotBlank() }
            .toSet()
    }

    val directoryRevoked = currentDirectory?.let { directory ->
        revokedDirectories.any { revoked ->
            directory == revoked || isChildPath(directory, revoked)
        }
    } == true

    val visibleFiles = remember(
        files,
        fileQuery,
        fileFilter,
        ascending,
        currentDirectory,
        revokedDirectories,
    ) {
        val query = fileQuery.trim()
        val directory = currentDirectory

        files.orEmpty()
            .asSequence()
            .filter { entry ->
                val path = normalizeFilePath(entry.path)

                directory == null ||
                    isChildPath(path, directory)
            }
            .filter { entry ->
                val path = normalizeFilePath(entry.path)

                revokedDirectories.none { revoked ->
                    isChildPath(path, revoked)
                }
            }
            .filter { entry ->
                when (fileFilter) {
                    1 -> entry.isDirectory
                    2 -> !entry.isDirectory
                    else -> true
                }
            }
            .filter { entry ->
                query.isBlank() ||
                    entry.name.contains(query, ignoreCase = true) ||
                    entry.path.contains(query, ignoreCase = true)
            }
            .sortedWith(
                compareByDescending<FileEntryPlaceholder> {
                    it.isDirectory
                }.thenComparator { first, second ->
                    val result = first.name.compareTo(
                        second.name,
                        ignoreCase = true,
                    )
                    if (ascending) result else -result
                }.thenBy {
                    it.path
                },
            )
            .toList()
    }

    val visibleUploads = remember(uploads, uploadQuery, uploadFilter) {
        val query = uploadQuery.trim()

        uploads.orEmpty()
            .filter { transfer ->
                val category = transferCategory(transfer.status)

                when (uploadFilter) {
                    1 -> category == TransferCategory.ACTIVE
                    2 -> category == TransferCategory.COMPLETED
                    3 -> category == TransferCategory.FAILED
                    else -> true
                }
            }
            .filter { transfer ->
                query.isBlank() ||
                    transfer.fileName.contains(query, ignoreCase = true) ||
                    transfer.targetNode.contains(query, ignoreCase = true)
            }
    }

    val activeUploadCount = remember(uploads) {
        uploads.orEmpty().count {
            transferCategory(it.status) == TransferCategory.ACTIVE
        }
    }

    val documentPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        val target = pickingFor
        pickingFor = null

        if (uri != null && target != null) {
            when {
                uri.scheme != "content" -> {
                    uploadError = "无法读取所选文件，请通过系统文件选择器重新选择。"
                }

                !canUpload ||
                    peer == null ||
                    peer.id != target.id ||
                    peer.nodeId != target.nodeId ||
                    peer.endpoint != target.endpoint -> {
                    uploadError = "目标节点已变化或不可用，请重新选择文件。"
                }

                else -> {
                    readingDocument = true
                    uploadError = null

                    scope.launch {
                        try {
                            val document = withContext(Dispatchers.IO) {
                                readSelectedDocument(
                                    context = context.applicationContext,
                                    uri = uri,
                                )
                            }

                            if (document == null) {
                                uploadError = "无法读取文件信息，请检查文件访问权限。 / Unable to read file metadata."
                            } else if (document.sizeBytes < 0L) {
                                uploadError = "无法确定所选文件大小，请先保存到本地存储后再上传。 / Cannot determine file size."
                            } else {
                                pendingUpload = SelectedUpload(
                                    uri = uri,
                                    name = document.name,
                                    sizeLabel = document.sizeLabel,
                                    sizeBytes = document.sizeBytes,
                                    target = target,
                                )
                            }
                        } finally {
                            readingDocument = false
                        }
                    }
                }
            }
        }
    }

    LaunchedEffect(fileQuery, fileFilter, ascending, currentDirectory) {
        fileListState.scrollToItem(0)
    }

    LaunchedEffect(uploadQuery, uploadFilter) {
        uploadListState.scrollToItem(0)
    }

    LaunchedEffect(runtimeMode, peer?.id) {
        currentDirectory = null
        fileQuery = ""
        fileFilter = 0
        selectedFile = null
    }

    LaunchedEffect(files) {
        val selected = selectedFile
        if (selected != null && files?.contains(selected) != true) {
            selectedFile = null
        }
    }

    LaunchedEffect(canUpload) {
        if (!canUpload) {
            pendingUpload = null
            pickingFor = null
        }
    }

    BackHandler(
        enabled = selectedTab == 0 &&
            currentDirectory != null &&
            selectedFile == null &&
            pendingUpload == null,
    ) {
        val parent = findParentDirectory(
            currentDirectory = currentDirectory,
            files = files.orEmpty(),
        )
        currentDirectory = parent
        fileQuery = ""
        fileFilter = 0
        onRefresh?.invoke(parent.orEmpty())
    }

    Column(
        modifier = modifier.fillMaxSize(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(
                    start = 16.dp,
                    end = 16.dp,
                    top = 16.dp,
                    bottom = 12.dp,
                ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = "文件",
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.semantics { heading() },
                )

                Text(
                    text = when (runtimeMode) {
                        RuntimeMode.LOCAL_PROOT -> "本地运行环境"
                        RuntimeMode.UNSELECTED -> "尚未选择运行方式"
                        else -> peer?.displayName ?: "尚未选择节点"
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            Button(
                enabled = canUpload &&
                    !readingDocument &&
                    pickingFor == null &&
                    pendingUpload == null,
                onClick = {
                    val target = peer ?: return@Button

                    if (!canUpload) return@Button

                    focusManager.clearFocus()
                    uploadError = null
                    pickingFor = target

                    try {
                        documentPicker.launch(arrayOf("*/*"))
                    } catch (_: Exception) {
                        pickingFor = null
                        uploadError = "无法打开系统文件选择器。"
                    }
                },
            ) {
                if (readingDocument) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                    )
                    Spacer(modifier = Modifier.width(8.dp))
                }

                Text(if (readingDocument) "读取中" else "上传文件")
            }
        }

        TabRow(
            selectedTabIndex = selectedTab,
        ) {
            Tab(
                selected = selectedTab == 0,
                onClick = {
                    focusManager.clearFocus()
                    selectedTab = 0
                },
                text = {
                    Text("文件列表")
                },
            )

            Tab(
                selected = selectedTab == 1,
                onClick = {
                    focusManager.clearFocus()
                    selectedTab = 1
                },
                text = {
                    Text(
                        if (activeUploadCount > 0) {
                            "上传记录（$activeUploadCount）"
                        } else {
                            "上传记录"
                        },
                    )
                },
            )
        }

        if (selectedTab == 0) {
            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
                state = fileListState,
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                item(key = "node_status") {
                    FileNodeCard(
                        runtimeMode = runtimeMode,
                        peer = peer,
                        unavailableReason = unavailableReason,
                        uploadAvailable = onUpload != null,
                    )
                }

                item(key = "external_mount_card") {
                    OutlinedCard(modifier = Modifier.fillMaxWidth()) {
                        Column(
                            modifier = Modifier.fillMaxWidth().padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = "外部目录动态挂载（SAF）/ External Folder",
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
                            )
                            if (externalFolderMount != null) {
                                Text(
                                    text = "已选目录：${externalFolderMount.displayName}（权限：${if (externalFolderMount.permissionValid) "有效" else "已失效"}）",
                                    style = MaterialTheme.typography.bodySmall,
                                )
                                Text(
                                    text = externalFolderMount.statusNote,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = if (externalFolderMount.permissionValid) {
                                        MaterialTheme.colorScheme.onSurfaceVariant
                                    } else {
                                        MaterialTheme.colorScheme.error
                                    },
                                )
                            } else {
                                Text(
                                    text = "可授权一个外部文件夹（SAF），不整目录复制。注意：真 Linux PRoot --bind 挂载在当前版本未实现/未验证。 / SAF grant recorded; PRoot --bind mount unverified.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                OutlinedButton(
                                    onClick = { runCatching { folderTreePicker.launch(null) } },
                                    modifier = Modifier.weight(1f),
                                ) {
                                    Text(if (externalFolderMount == null) "授权目录 / Pick" else "重新授权 / Re-grant")
                                }
                                if (externalFolderMount != null && onClearExternalFolder != null) {
                                    TextButton(onClick = onClearExternalFolder) {
                                        Text("移除 / Clear")
                                    }
                                }
                            }
                        }
                    }
                }

                if (unavailableReason == null && (onRefresh != null || onCreateDir != null)) {
                    item(key = "remote_actions_row") {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (onRefresh != null) {
                                OutlinedButton(
                                    onClick = { onRefresh(currentDirectory.orEmpty()) },
                                    enabled = !filesLoading,
                                    modifier = Modifier.weight(1f),
                                ) {
                                    Text(if (filesLoading) "刷新中…" else "刷新列表 / Refresh")
                                }
                            }
                            if (onCreateDir != null) {
                                OutlinedButton(
                                    onClick = {
                                        newDirName = ""
                                        showCreateDirDialog = true
                                    },
                                    modifier = Modifier.weight(1f),
                                ) {
                                    Text("新建目录 / Mkdir")
                                }
                            }
                        }
                    }
                }

                filesError?.takeIf { it.isNotBlank() }?.let { err ->
                    item(key = "files_rpc_error") {
                        FileNoticeCard(
                            title = "读取节点文件失败 / Failed to load files",
                            message = err,
                            isError = true,
                        )
                    }
                }

                uploadError?.let { message ->
                    item(key = "upload_error") {
                        FileNoticeCard(
                            title = "上传未开始",
                            message = message,
                            isError = true,
                            onDismiss = { uploadError = null },
                        )
                    }
                }

                if (unavailableReason == null) {
                    if (externalWorkspaceRevoked) {
                        item(key = "workspace_revoked") {
                            FileNoticeCard(
                                title = "外部工作区授权已失效",
                                message = "外部目录访问授权已撤销，请重新授权后再访问。",
                                isError = true,
                            )
                        }
                    }

                    if (revokedDirectories.isNotEmpty()) {
                        item(key = "revoked_mounts") {
                            FileNoticeCard(
                                title = "部分目录已失去访问权限",
                                message = "有 ${revokedDirectories.size} 个外部挂载目录的授权已撤销。请在对应设备重新授权后再访问。",
                                isError = true,
                            )
                        }
                    }

                    if (files != null) {
                        item(key = "file_search") {
                            FileSearchField(
                                value = fileQuery,
                                onValueChange = { fileQuery = it },
                                placeholder = "搜索文件名或路径",
                            )
                        }

                        item(key = "file_filter") {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                listOf("全部", "文件夹", "文件").forEachIndexed { index, label ->
                                    FilterChip(
                                        selected = fileFilter == index,
                                        onClick = { fileFilter = index },
                                        label = { Text(label) },
                                    )
                                }

                                TextButton(
                                    onClick = { ascending = !ascending },
                                ) {
                                    Text(
                                        if (ascending) "名称 ↑" else "名称 ↓",
                                    )
                                }
                            }
                        }

                        item(key = "file_directory") {
                            Column(
                                modifier = Modifier.fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                val directory = currentDirectory

                                if (directory != null) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        TextButton(
                                            onClick = {
                                                val parent = findParentDirectory(
                                                    currentDirectory = directory,
                                                    files = files,
                                                )
                                                currentDirectory = parent
                                                fileQuery = ""
                                                fileFilter = 0
                                                onRefresh?.invoke(parent.orEmpty())
                                            },
                                        ) {
                                            Text("上一级")
                                        }

                                        TextButton(
                                            onClick = {
                                                currentDirectory = null
                                                fileQuery = ""
                                                fileFilter = 0
                                                onRefresh?.invoke("")
                                            },
                                        ) {
                                            Text("全部文件")
                                        }
                                    }

                                    SelectionContainer {
                                        Text(
                                            text = directory,
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }

                                Text(
                                    text = buildString {
                                        append(if (directory == null) "全部文件" else "目录内文件")
                                        append(" · ")
                                        append(visibleFiles.size)
                                        append(" 项")
                                    },
                                    style = MaterialTheme.typography.labelLarge,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }

                    when {
                        files == null -> {
                            item(key = "files_unavailable") {
                                FileEmptyState(
                                    title = "文件列表暂未接入",
                                    description = "当前版本尚未提供节点文件列表数据，暂时无法浏览远程文件。",
                                )
                            }
                        }

                        directoryRevoked -> {
                            item(key = "directory_revoked") {
                                FileEmptyState(
                                    title = "目录授权已撤销",
                                    description = "该目录当前不可访问，请在对应设备重新授予目录访问权限。",
                                    actionLabel = "返回全部文件",
                                    onAction = {
                                        currentDirectory = null
                                        fileQuery = ""
                                        fileFilter = 0
                                        onRefresh?.invoke("")
                                    },
                                )
                            }
                        }

                        files.isEmpty() -> {
                            item(key = "files_empty") {
                                FileEmptyState(
                                    title = "暂无文件",
                                    description = "当前节点没有可展示的文件或目录。",
                                )
                            }
                        }

                        visibleFiles.isEmpty() -> {
                            item(key = "files_no_results") {
                                val filtering = fileQuery.isNotBlank() || fileFilter != 0

                                FileEmptyState(
                                    title = if (filtering) {
                                        "没有符合条件的文件"
                                    } else {
                                        "暂无可展示的内容"
                                    },
                                    description = if (filtering) {
                                        "请更换关键词或调整筛选条件。"
                                    } else {
                                        "当前文件列表中没有该目录下的可访问内容。"
                                    },
                                    actionLabel = if (filtering) {
                                        "清除筛选"
                                    } else {
                                        "返回全部文件"
                                    },
                                    onAction = {
                                        if (!filtering) {
                                            currentDirectory = null
                                            onRefresh?.invoke("")
                                        }
                                        fileQuery = ""
                                        fileFilter = 0
                                    },
                                )
                            }
                        }

                        else -> {
                            items(
                                items = visibleFiles,
                            ) { entry ->
                                FileEntryCard(
                                    entry = entry,
                                    onClick = {
                                        if (
                                            entry.isDirectory &&
                                            !entry.externalMountRevoked &&
                                            entry.path.isNotBlank()
                                        ) {
                                            val nextDir = normalizeFilePath(entry.path)
                                            currentDirectory = nextDir
                                            fileQuery = ""
                                            fileFilter = 0
                                            onRefresh?.invoke(nextDir)
                                        } else {
                                            selectedFile = entry
                                        }
                                    },
                                    onDetails = {
                                        selectedFile = entry
                                    },
                                )
                            }
                        }
                    }
                } else {
                    item(key = "files_access_unavailable") {
                        FileEmptyState(
                            title = when (runtimeMode) {
                                RuntimeMode.UNSELECTED -> "请选择运行方式"
                                RuntimeMode.LOCAL_PROOT -> "本地 PRoot 工作区未挂载 / Unverified"
                                else -> if (peer == null) {
                                    "尚未选择节点"
                                } else {
                                    "当前节点不可访问"
                                }
                            },
                            description = when (runtimeMode) {
                                RuntimeMode.UNSELECTED -> "请先选择连接电脑或连接服务器模式。"
                                RuntimeMode.LOCAL_PROOT -> "可使用上方卡片授权 SAF 外部文件夹；真 Linux PRoot --bind 挂载在当前版本未实现/未验证，远程文件列表需切换至远程节点模式。"
                                else -> if (peer == null) {
                                    "请前往节点页完成配对并选择目标节点。"
                                } else {
                                    unavailableReason
                                }
                            },
                        )
                    }
                }
            }
        } else {
            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
                state = uploadListState,
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                uploadError?.let { message ->
                    item(key = "transfer_error") {
                        FileNoticeCard(
                            title = "上传未开始",
                            message = message,
                            isError = true,
                            onDismiss = { uploadError = null },
                        )
                    }
                }

                if (uploads != null && uploads.isNotEmpty()) {
                    item(key = "upload_overview") {
                        UploadOverviewCard(uploads = uploads)
                    }

                    item(key = "upload_search") {
                        FileSearchField(
                            value = uploadQuery,
                            onValueChange = { uploadQuery = it },
                            placeholder = "搜索文件名或目标节点",
                        )
                    }

                    item(key = "upload_filters") {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            listOf(
                                "全部",
                                "进行中",
                                "已完成",
                                "失败",
                            ).forEachIndexed { index, label ->
                                FilterChip(
                                    selected = uploadFilter == index,
                                    onClick = { uploadFilter = index },
                                    label = { Text(label) },
                                )
                            }
                        }
                    }
                }

                when {
                    uploads == null -> {
                        item(key = "uploads_unavailable") {
                            FileEmptyState(
                                title = "上传记录暂未接入",
                                description = "当前版本尚未提供上传任务和传输进度数据。",
                            )
                        }
                    }

                    uploads.isEmpty() -> {
                        item(key = "uploads_empty") {
                            FileEmptyState(
                                title = "暂无上传记录",
                                description = if (canUpload) {
                                    "通过右上角的“上传文件”选择文件，上传任务将在这里显示。"
                                } else {
                                    unavailableReason ?: "文件上传功能暂未接入。"
                                },
                            )
                        }
                    }

                    visibleUploads.isEmpty() -> {
                        item(key = "uploads_no_results") {
                            FileEmptyState(
                                title = "没有符合条件的记录",
                                description = "请更换关键词或调整筛选条件。",
                                actionLabel = "清除筛选",
                                onAction = {
                                    uploadQuery = ""
                                    uploadFilter = 0
                                },
                            )
                        }
                    }

                    else -> {
                        items(
                            items = visibleUploads,
                            key = { it.id },
                        ) { transfer ->
                            UploadTransferCard(
                                transfer = transfer,
                                onRetry = if (transfer.canRetry && onRetryUpload != null) {
                                    { onRetryUpload(transfer.id) }
                                } else {
                                    null
                                },
                                onCancel = if (transfer.canCancel && onCancelUpload != null) {
                                    { onCancelUpload(transfer.id) }
                                } else {
                                    null
                                },
                            )
                        }
                    }
                }
            }
        }
    }

    if (showCreateDirDialog) {
        AlertDialog(
            onDismissRequest = { showCreateDirDialog = false },
            title = { Text("新建目录 / New Folder") },
            text = {
                OutlinedTextField(
                    value = newDirName,
                    onValueChange = { newDirName = it },
                    singleLine = true,
                    label = { Text("目录名 / Folder name") },
                )
            },
            confirmButton = {
                Button(
                    enabled = newDirName.isNotBlank() && onCreateDir != null,
                    onClick = {
                        val name = newDirName.trim().trim('/')
                        val targetPath = if (currentDirectory.isNullOrBlank()) name else "${currentDirectory}/$name"
                        showCreateDirDialog = false
                        onCreateDir?.invoke(targetPath)
                    },
                ) {
                    Text("创建 / Create")
                }
            },
            dismissButton = {
                TextButton(onClick = { showCreateDirDialog = false }) {
                    Text("取消 / Cancel")
                }
            },
        )
    }

    filePreview?.let { preview ->
        AlertDialog(
            onDismissRequest = { onDismissPreview?.invoke() },
            title = { Text(preview.path) },
            text = {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    if (preview.previewable && preview.content != null) {
                        SelectionContainer {
                            Text(
                                text = preview.content,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    } else {
                        Text(
                            text = "无法预览（原因：${preview.reason ?: "不支持"}，大小：${preview.sizeBytes} B） / Preview unavailable.",
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { onDismissPreview?.invoke() }) {
                    Text("关闭 / Close")
                }
            },
        )
    }

    selectedFile?.let { entry ->
        FileDetailsDialog(
            entry = entry,
            onDismiss = { selectedFile = null },
            onPreview = if (!entry.isDirectory && onPreview != null) {
                {
                    selectedFile = null
                    onPreview(entry.path)
                }
            } else {
                null
            },
            onDelete = if (onDelete != null && !entry.externalMountRevoked) {
                {
                    selectedFile = null
                    onDelete(entry.path)
                }
            } else {
                null
            },
            onOpenDirectory = if (
                entry.isDirectory &&
                !entry.externalMountRevoked &&
                entry.path.isNotBlank()
            ) {
                {
                    currentDirectory = normalizeFilePath(entry.path)
                    fileQuery = ""
                    fileFilter = 0
                    selectedFile = null
                    onRefresh?.invoke(normalizeFilePath(entry.path))
                }
            } else {
                null
            },
        )
    }

    pendingUpload?.let { document ->
        val targetStillValid = canUpload &&
            peer != null &&
            peer.id == document.target.id &&
            peer.nodeId == document.target.nodeId &&
            peer.endpoint == document.target.endpoint

        AlertDialog(
            onDismissRequest = { pendingUpload = null },
            title = {
                Text("确认上传文件")
            },
            text = {
                Column(
                    modifier = Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    FileDetailField(
                        label = "文件名称",
                        value = document.name,
                    )

                    FileDetailField(
                        label = "文件大小",
                        value = document.sizeLabel,
                    )

                    FileDetailField(
                        label = "目标节点",
                        value = document.target.displayName,
                    )

                    FileDetailField(
                        label = "节点地址",
                        value = document.target.endpoint,
                    )

                    if (!document.target.tls) {
                        Text(
                            text = "该节点未启用 TLS 加密，请勿上传敏感文件。",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }

                    if (!targetStillValid) {
                        Text(
                            text = "目标节点已变化或不可用，请重新选择文件。",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.error,
                        )
                    } else {
                        Text(
                            text = "确认后，仅将本次选择的文件提交至上述节点。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = targetStillValid,
                    onClick = {
                        val target = peer
                        val submit = onUpload

                        if (
                            targetStillValid &&
                            target != null &&
                            submit != null
                        ) {
                            pendingUpload = null

                            try {
                                submit(target, document.uri, document.name, document.sizeBytes)
                                selectedTab = 1
                                uploadQuery = ""
                                uploadFilter = 0
                            } catch (_: Exception) {
                                uploadError = "无法提交上传任务，请检查文件权限和节点连接。"
                            }
                        }
                    },
                ) {
                    Text("确认上传")
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { pendingUpload = null },
                ) {
                    Text("取消")
                }
            },
        )
    }
}

@Composable
private fun FileNodeCard(
    runtimeMode: RuntimeMode,
    peer: SavedNodePeer?,
    unavailableReason: String?,
    uploadAvailable: Boolean,
) {
    val connected = peer?.connectionState == NodeConnectionState.CONNECTED &&
        peer.trustStatus == NodePairStatus.APPROVED

    Card(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceVariant,
        ),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = when (runtimeMode) {
                        RuntimeMode.REMOTE_DESKTOP -> "电脑节点"
                        RuntimeMode.REMOTE_SERVER -> "服务器节点"
                        RuntimeMode.LOCAL_PROOT -> "本地运行"
                        RuntimeMode.UNSELECTED -> "运行方式"
                    },
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                )

                FileStatusBadge(
                    text = when {
                        runtimeMode == RuntimeMode.LOCAL_PROOT -> "暂未开放"
                        runtimeMode == RuntimeMode.UNSELECTED -> "未选择"
                        peer == null -> "未选择节点"
                        peer.trustStatus != NodePairStatus.APPROVED -> {
                            pairStatusLabel(peer.trustStatus)
                        }
                        else -> connectionStatusLabel(peer.connectionState)
                    },
                    positive = connected && unavailableReason == null,
                    error = peer?.connectionState == NodeConnectionState.UNTRUSTED ||
                        peer?.trustStatus == NodePairStatus.REVOKED,
                )
            }

            if (
                peer != null &&
                (runtimeMode == RuntimeMode.REMOTE_DESKTOP ||
                    runtimeMode == RuntimeMode.REMOTE_SERVER)
            ) {
                Text(
                    text = peer.endpoint,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )

                Text(
                    text = when {
                        !connected -> "文件传输：等待可信节点连接"
                        peer.capabilities.fileTransfer -> "文件传输：节点支持"
                        else -> "文件传输：节点未声明支持"
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )

                if (!peer.tls) {
                    Text(
                        text = "当前连接未启用 TLS，请避免传输敏感文件。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }

            if (unavailableReason == null && !uploadAvailable) {
                Text(
                    text = "上传功能暂未接入，当前仅支持查看已有数据。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun FileSearchField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
) {
    val focusManager = LocalFocusManager.current

    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        modifier = Modifier.fillMaxWidth(),
        singleLine = true,
        placeholder = { Text(placeholder) },
        trailingIcon = {
            if (value.isNotEmpty()) {
                TextButton(
                    onClick = {
                        onValueChange("")
                        focusManager.clearFocus()
                    },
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
        shape = RoundedCornerShape(12.dp),
    )
}

@Composable
private fun FileEntryCard(
    entry: FileEntryPlaceholder,
    onClick: () -> Unit,
    onDetails: () -> Unit,
) {
    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(onClick = onClick)
                .padding(
                    start = 14.dp,
                    top = 14.dp,
                    end = 8.dp,
                    bottom = 14.dp,
                ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = when {
                    entry.externalMountRevoked -> MaterialTheme.colorScheme.errorContainer
                    entry.isDirectory -> MaterialTheme.colorScheme.primaryContainer
                    else -> MaterialTheme.colorScheme.secondaryContainer
                },
                modifier = Modifier.size(44.dp),
            ) {
                Box(
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = when {
                            entry.externalMountRevoked -> "失效"
                            entry.isDirectory -> "目录"
                            else -> fileTypeLabel(entry.name)
                        },
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Medium,
                        color = when {
                            entry.externalMountRevoked -> MaterialTheme.colorScheme.onErrorContainer
                            entry.isDirectory -> MaterialTheme.colorScheme.onPrimaryContainer
                            else -> MaterialTheme.colorScheme.onSecondaryContainer
                        },
                        maxLines = 1,
                    )
                }
            }

            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Text(
                    text = entry.name.ifBlank { "未命名" },
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.Medium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                Text(
                    text = entry.path.ifBlank { "未提供路径" },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                if (entry.externalMountRevoked) {
                    Text(
                        text = "外部挂载授权已撤销",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.error,
                    )
                } else {
                    Text(
                        text = if (entry.isDirectory) {
                            "文件夹"
                        } else {
                            entry.sizeLabel.ifBlank { "大小未知" }
                        },
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }

            TextButton(
                onClick = onDetails,
            ) {
                Text("详情")
            }
        }
    }
}

@Composable
private fun FileDetailsDialog(
    entry: FileEntryPlaceholder,
    onDismiss: () -> Unit,
    onOpenDirectory: (() -> Unit)?,
    onPreview: (() -> Unit)? = null,
    onDelete: (() -> Unit)? = null,
) {
    val context = LocalContext.current

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(if (entry.isDirectory) "目录详情" else "文件详情")
        },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                FileDetailField(
                    label = "名称",
                    value = entry.name.ifBlank { "未命名" },
                )

                FileDetailField(
                    label = "类型",
                    value = if (entry.isDirectory) {
                        "文件夹"
                    } else {
                        fileTypeLabel(entry.name)
                    },
                )

                if (!entry.isDirectory) {
                    FileDetailField(
                        label = "大小",
                        value = entry.sizeLabel.ifBlank { "未知" },
                    )
                }

                FileDetailField(
                    label = "完整路径",
                    value = entry.path.ifBlank { "未提供路径" },
                )

                if (entry.path.isNotBlank()) {
                    OutlinedButton(
                        onClick = {
                            copyFilePath(
                                context = context,
                                path = entry.path,
                            )
                        },
                    ) {
                        Text("复制路径")
                    }
                }

                if (entry.externalMountRevoked) {
                    Text(
                        text = "外部挂载授权已撤销，无法访问该文件或目录。请在对应设备重新授权。",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.error,
                    )
                }

                if (onPreview != null || onDelete != null) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (onPreview != null) {
                            OutlinedButton(onClick = onPreview, modifier = Modifier.weight(1f)) {
                                Text("预览文本 / Preview")
                            }
                        }
                        if (onDelete != null) {
                            OutlinedButton(onClick = onDelete, modifier = Modifier.weight(1f)) {
                                Text("删除 / Delete", color = MaterialTheme.colorScheme.error)
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            if (onOpenDirectory != null) {
                Button(onClick = onOpenDirectory) {
                    Text("查看目录")
                }
            } else {
                TextButton(onClick = onDismiss) {
                    Text("知道了")
                }
            }
        },
        dismissButton = {
            if (onOpenDirectory != null) {
                TextButton(onClick = onDismiss) {
                    Text("关闭")
                }
            }
        },
    )
}

@Composable
private fun FileDetailField(
    label: String,
    value: String,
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
                text = value,
                style = MaterialTheme.typography.bodyMedium,
            )
        }
    }
}

@Composable
private fun UploadOverviewCard(
    uploads: List<UploadTransferPlaceholder>,
) {
    val activeCount = uploads.count {
        transferCategory(it.status) == TransferCategory.ACTIVE
    }

    val completedCount = uploads.count {
        transferCategory(it.status) == TransferCategory.COMPLETED
    }

    val failedCount = uploads.count {
        transferCategory(it.status) == TransferCategory.FAILED
    }

    Card(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceVariant,
        ),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 18.dp, horizontal = 8.dp),
            horizontalArrangement = Arrangement.SpaceEvenly,
        ) {
            UploadCount(
                label = "全部",
                count = uploads.size,
                modifier = Modifier.weight(1f),
            )

            UploadCount(
                label = "进行中",
                count = activeCount,
                modifier = Modifier.weight(1f),
            )

            UploadCount(
                label = "已完成",
                count = completedCount,
                modifier = Modifier.weight(1f),
            )

            UploadCount(
                label = "失败",
                count = failedCount,
                isError = failedCount > 0,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun UploadCount(
    label: String,
    count: Int,
    modifier: Modifier = Modifier,
    isError: Boolean = false,
) {
    Column(
        modifier = modifier,
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = count.toString(),
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.SemiBold,
            color = if (isError) {
                MaterialTheme.colorScheme.error
            } else {
                MaterialTheme.colorScheme.onSurface
            },
        )

        Text(
            text = label,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun UploadTransferCard(
    transfer: UploadTransferPlaceholder,
    onRetry: (() -> Unit)? = null,
    onCancel: (() -> Unit)? = null,
) {
    val category = transferCategory(transfer.status)
    val progress = transfer.progressPercent.coerceIn(0, 100)

    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = transfer.fileName.ifBlank { "未命名文件" },
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.Medium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                FileStatusBadge(
                    text = transferStatusLabel(transfer.status),
                    positive = category == TransferCategory.COMPLETED,
                    error = category == TransferCategory.FAILED,
                )
            }

            Text(
                text = "目标节点：${transfer.targetNode.ifBlank { "未提供" }}",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )

            LinearProgressIndicator(
                progress = { progress / 100f },
                modifier = Modifier
                    .fillMaxWidth()
                    .height(6.dp),
                color = when (category) {
                    TransferCategory.FAILED -> MaterialTheme.colorScheme.error
                    TransferCategory.CANCELLED -> MaterialTheme.colorScheme.outline
                    else -> MaterialTheme.colorScheme.primary
                },
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "上传进度 / Progress",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )

                Text(
                    text = "$progress%",
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.Medium,
                )
            }

            transfer.errorMessage?.takeIf { it.isNotBlank() }?.let { err ->
                Text(
                    text = err,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }

            if (onRetry != null || onCancel != null) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (onCancel != null) {
                        OutlinedButton(onClick = onCancel, modifier = Modifier.weight(1f)) {
                            Text("取消 / Cancel")
                        }
                    }
                    if (onRetry != null) {
                        Button(onClick = onRetry, modifier = Modifier.weight(1f)) {
                            Text("重试 / Retry")
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun FileStatusBadge(
    text: String,
    positive: Boolean = false,
    error: Boolean = false,
) {
    val backgroundColor = when {
        error -> MaterialTheme.colorScheme.errorContainer
        positive -> MaterialTheme.colorScheme.primaryContainer
        else -> MaterialTheme.colorScheme.surface
    }

    val foregroundColor = when {
        error -> MaterialTheme.colorScheme.onErrorContainer
        positive -> MaterialTheme.colorScheme.onPrimaryContainer
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }

    Surface(
        color = backgroundColor,
        shape = RoundedCornerShape(6.dp),
    ) {
        Text(
            text = text,
            modifier = Modifier.padding(
                horizontal = 9.dp,
                vertical = 5.dp,
            ),
            style = MaterialTheme.typography.labelMedium,
            color = foregroundColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun FileNoticeCard(
    title: String,
    message: String,
    isError: Boolean = false,
    onDismiss: (() -> Unit)? = null,
) {
    val containerColor = if (isError) {
        MaterialTheme.colorScheme.errorContainer
    } else {
        MaterialTheme.colorScheme.secondaryContainer
    }

    val contentColor = if (isError) {
        MaterialTheme.colorScheme.onErrorContainer
    } else {
        MaterialTheme.colorScheme.onSecondaryContainer
    }

    Card(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(
            containerColor = containerColor,
            contentColor = contentColor,
        ),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
            )

            Text(
                text = message,
                style = MaterialTheme.typography.bodyMedium,
            )

            if (onDismiss != null) {
                TextButton(
                    onClick = onDismiss,
                    modifier = Modifier.align(Alignment.End),
                ) {
                    Text("知道了")
                }
            }
        }
    }
}

@Composable
private fun FileEmptyState(
    title: String,
    description: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    OutlinedCard(
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 24.dp, vertical = 36.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                textAlign = TextAlign.Center,
            )

            Text(
                text = description,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
            )

            if (actionLabel != null && onAction != null) {
                OutlinedButton(onClick = onAction) {
                    Text(actionLabel)
                }
            }
        }
    }
}

private data class SelectedUpload(
    val uri: Uri,
    val name: String,
    val sizeLabel: String,
    val sizeBytes: Long,
    val target: SavedNodePeer,
)

private data class DocumentMetadata(
    val name: String,
    val sizeLabel: String,
    val sizeBytes: Long,
)

private enum class TransferCategory {
    ACTIVE,
    COMPLETED,
    FAILED,
    CANCELLED,
    OTHER,
}

private fun fileAccessUnavailableReason(
    runtimeMode: RuntimeMode,
    peer: SavedNodePeer?,
): String? {
    return when {
        runtimeMode == RuntimeMode.UNSELECTED -> {
            "尚未选择运行方式。"
        }

        runtimeMode == RuntimeMode.LOCAL_PROOT -> {
            "本地运行环境尚未开放。"
        }

        peer == null -> {
            "请先在节点页选择目标节点。"
        }

        peer.trustStatus != NodePairStatus.APPROVED -> {
            when (peer.trustStatus) {
                NodePairStatus.PENDING -> "配对申请尚未获批，请在目标节点完成审批。"
                NodePairStatus.REJECTED -> "配对申请已被拒绝，请重新发起配对。"
                NodePairStatus.EXPIRED -> "配对申请已过期，请重新扫码配对。"
                NodePairStatus.REVOKED -> "节点信任关系已撤销，请重新配对。"
                NodePairStatus.CANCELLED -> "配对申请已取消。"
                NodePairStatus.APPROVED -> null
            }
        }

        peer.connectionState != NodeConnectionState.CONNECTED -> {
            when (peer.connectionState) {
                NodeConnectionState.DISCONNECTED -> "节点已断开，请在节点页重新连接。"
                NodeConnectionState.CONNECTING -> "正在连接节点，请等待连接完成。"
                NodeConnectionState.RECONNECTING -> "节点正在重新连接，请稍后再试。"
                NodeConnectionState.RETRY_EXHAUSTED -> "自动重连次数已用尽，请在节点页手动重连。"
                NodeConnectionState.UNTRUSTED -> "节点不再可信，请检查配对状态。"
                NodeConnectionState.CONNECTED -> null
            }
        }

        !peer.capabilities.fileTransfer -> {
            "当前节点未声明支持文件传输，暂时无法使用文件功能。"
        }

        else -> null
    }
}

private fun pairStatusLabel(status: NodePairStatus): String {
    return when (status) {
        NodePairStatus.PENDING -> "待批准"
        NodePairStatus.APPROVED -> "已配对"
        NodePairStatus.REJECTED -> "已拒绝"
        NodePairStatus.EXPIRED -> "已过期"
        NodePairStatus.REVOKED -> "已撤销"
        NodePairStatus.CANCELLED -> "已取消"
    }
}

private fun connectionStatusLabel(status: NodeConnectionState): String {
    return when (status) {
        NodeConnectionState.DISCONNECTED -> "未连接"
        NodeConnectionState.CONNECTING -> "连接中"
        NodeConnectionState.RECONNECTING -> "重连中"
        NodeConnectionState.CONNECTED -> "已连接"
        NodeConnectionState.RETRY_EXHAUSTED -> "重连失败"
        NodeConnectionState.UNTRUSTED -> "不可信"
    }
}

private fun transferCategory(status: String): TransferCategory {
    return when (status.trim().lowercase(Locale.ROOT)) {
        "pending",
        "queued",
        "waiting",
        "preparing",
        "uploading",
        "running",
        "transferring",
        "in_progress",
        "pending_upload",
        "等待中",
        "等待上传",
        "排队中",
        "准备中",
        "上传中",
        "传输中",
        "进行中",
        -> TransferCategory.ACTIVE

        "completed",
        "complete",
        "done",
        "success",
        "succeeded",
        "uploaded",
        "已完成",
        "上传成功",
        "成功",
        -> TransferCategory.COMPLETED

        "failed",
        "failure",
        "error",
        "失败",
        "上传失败",
        -> TransferCategory.FAILED

        "cancelled",
        "canceled",
        "已取消",
        "取消",
        -> TransferCategory.CANCELLED

        else -> TransferCategory.OTHER
    }
}

private fun transferStatusLabel(status: String): String {
    return when (status.trim().lowercase(Locale.ROOT)) {
        "pending", "waiting", "pending_upload" -> "等待上传"
        "queued" -> "排队中"
        "preparing" -> "准备中"
        "uploading", "running", "transferring", "in_progress" -> "上传中"
        "completed", "complete", "done", "success", "succeeded", "uploaded" -> "已完成"
        "failed", "failure", "error" -> "上传失败"
        "cancelled", "canceled" -> "已取消"
        "paused" -> "已暂停"
        "interrupted" -> "已中断"
        "" -> "状态未知"
        else -> status.trim()
    }
}

private fun fileTypeLabel(name: String): String {
    return when (
        name.substringAfterLast('.', "").lowercase(Locale.ROOT)
    ) {
        "jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "avif", "svg" -> "图片"
        "mp4", "mkv", "avi", "mov", "webm", "m4v" -> "视频"
        "mp3", "flac", "wav", "aac", "ogg", "m4a" -> "音频"
        "pdf" -> "PDF"
        "doc", "docx", "odt" -> "文档"
        "xls", "xlsx", "csv", "ods" -> "表格"
        "ppt", "pptx", "odp" -> "演示"
        "zip", "rar", "7z", "tar", "gz", "xz", "bz2" -> "压缩"
        "txt", "md", "log", "rtf" -> "文本"
        "kt", "java", "py", "js", "ts", "json", "xml", "html", "css", "yaml", "yml" -> "代码"
        "apk", "aab" -> "应用"
        else -> "文件"
    }
}

/**
 * 仅用于列表展示和目录筛选，不用于构造远程文件访问请求。
 */
private fun normalizeFilePath(path: String): String {
    val normalized = path.replace('\\', '/')

    return when {
        normalized == "/" -> "/"
        normalized.isEmpty() -> ""
        else -> normalized.trimEnd('/')
    }
}

private fun isChildPath(
    path: String,
    parent: String,
): Boolean {
    if (path.isBlank() || parent.isBlank() || path == parent) {
        return false
    }

    return if (parent == "/") {
        path.startsWith("/")
    } else {
        path.startsWith("$parent/")
    }
}

private fun findParentDirectory(
    currentDirectory: String?,
    files: List<FileEntryPlaceholder>,
): String? {
    val current = currentDirectory?.let { normalizeFilePath(it) }?.takeIf { it.isNotBlank() && it != "/" }
        ?: return null

    val fromList = files.asSequence()
        .filter { it.isDirectory && !it.externalMountRevoked }
        .map { normalizeFilePath(it.path) }
        .filter { it.isNotBlank() && isChildPath(current, it) }
        .maxByOrNull { it.length }
    if (fromList != null) return fromList

    val slash = current.lastIndexOf('/')
    return when {
        slash > 0 -> current.substring(0, slash)
        slash == 0 -> "/"
        else -> null
    }
}

private fun copyFilePath(
    context: Context,
    path: String,
) {
    try {
        val clipboard = context.getSystemService(
            Context.CLIPBOARD_SERVICE,
        ) as ClipboardManager

        clipboard.setPrimaryClip(
            ClipData.newPlainText("文件路径", path),
        )

        Toast.makeText(
            context,
            "路径已复制",
            Toast.LENGTH_SHORT,
        ).show()
    } catch (_: Exception) {
        Toast.makeText(
            context,
            "复制失败，请长按路径手动复制",
            Toast.LENGTH_SHORT,
        ).show()
    }
}

/**
 * 只查询用户通过系统文件选择器授予的文档元数据。
 * 不申请全盘存储权限，不持久化 URI 权限，不读取文件内容。
 */
private fun readSelectedDocument(
    context: Context,
    uri: Uri,
): DocumentMetadata? {
    if (uri.scheme != "content") return null

    return try {
        context.contentResolver.query(
            uri,
            arrayOf(
                OpenableColumns.DISPLAY_NAME,
                OpenableColumns.SIZE,
            ),
            null,
            null,
            null,
        )?.use { cursor ->
            if (!cursor.moveToFirst()) {
                return@use null
            }

            val nameIndex = cursor.getColumnIndex(
                OpenableColumns.DISPLAY_NAME,
            )
            val sizeIndex = cursor.getColumnIndex(
                OpenableColumns.SIZE,
            )

            val name = if (nameIndex >= 0 && !cursor.isNull(nameIndex)) {
                cursor.getString(nameIndex)
            } else {
                null
            }

            val size = if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) {
                cursor.getLong(sizeIndex)
            } else {
                null
            }
            val resolvedSize = if (size != null && size >= 0L) {
                size
            } else {
                runCatching {
                    context.contentResolver.openAssetFileDescriptor(uri, "r")?.use { fd ->
                        fd.length.takeIf { it >= 0L }
                    }
                }.getOrNull()
            }

            DocumentMetadata(
                name = name?.takeIf { it.isNotBlank() } ?: "未命名文件",
                sizeLabel = formatDocumentSize(resolvedSize),
                sizeBytes = resolvedSize ?: -1L,
            )
        }
    } catch (_: Exception) {
        null
    }
}

private fun formatDocumentSize(bytes: Long?): String {
    if (bytes == null || bytes < 0L) return "大小未知"
    if (bytes < 1024L) return "$bytes B"

    val units = arrayOf("B", "KB", "MB", "GB", "TB", "PB")
    var value = bytes.toDouble()
    var unitIndex = 0

    while (value >= 1024.0 && unitIndex < units.lastIndex) {
        value /= 1024.0
        unitIndex++
    }

    return String.format(
        Locale.CHINA,
        "%.1f %s",
        value,
        units[unitIndex],
    )
}