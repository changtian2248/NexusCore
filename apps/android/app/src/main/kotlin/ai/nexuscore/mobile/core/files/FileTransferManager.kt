package ai.nexuscore.mobile.core.files

import ai.nexuscore.mobile.core.models.SavedNodePeer
import ai.nexuscore.mobile.core.models.UploadTransferPlaceholder
import ai.nexuscore.mobile.core.network.NodeApiClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.io.InputStream
import java.util.UUID

private data class UploadTaskRecord(
    val id: String,
    val peer: SavedNodePeer,
    val uriString: String,
    val fileName: String,
    val targetDir: String,
    val sizeBytes: Long,
)

/**
 * 远程文件分块上传管理器：真实进度、失败重试与取消清理。
 */
class FileTransferManager(
    private val scope: CoroutineScope,
    private val apiClient: NodeApiClient,
    private val tokenProvider: (peerNodeId: String) -> String?,
    private val openUriStream: (uriString: String) -> InputStream,
    private val onCompletedCallback: (targetDir: String) -> Unit = {},
) {
    private val _uploads = MutableStateFlow<List<UploadTransferPlaceholder>>(emptyList())
    val uploads: StateFlow<List<UploadTransferPlaceholder>> = _uploads.asStateFlow()

    private val records = mutableMapOf<String, UploadTaskRecord>()
    private val jobs = mutableMapOf<String, Job>()

    fun enqueueUpload(
        peer: SavedNodePeer,
        uriString: String,
        fileName: String,
        targetDir: String,
        sizeBytes: Long,
    ): String {
        val id = "tx_${UUID.randomUUID().toString().take(8)}"
        val record = UploadTaskRecord(
            id = id,
            peer = peer,
            uriString = uriString,
            fileName = fileName,
            targetDir = targetDir,
            sizeBytes = sizeBytes,
        )
        records[id] = record
        val initial = UploadTransferPlaceholder(
            id = id,
            fileName = fileName,
            targetNode = peer.displayName,
            progressPercent = 0,
            status = "pending",
            uploadedBytes = 0L,
            totalBytes = sizeBytes,
            canRetry = false,
            canCancel = true,
        )
        _uploads.update { listOf(initial) + it }
        launchRecord(record)
        return id
    }

    fun retryUpload(uploadId: String): Boolean {
        val record = records[uploadId] ?: return false
        jobs[uploadId]?.cancel()
        updateItem(uploadId) {
            it.copy(
                progressPercent = 0,
                status = "uploading",
                uploadedBytes = 0L,
                errorMessage = null,
                canRetry = false,
                canCancel = true,
            )
        }
        launchRecord(record)
        return true
    }

    fun cancelUpload(uploadId: String) {
        val job = jobs.remove(uploadId)
        if (job != null && job.isActive) {
            job.cancel()
        } else {
            updateItem(uploadId) {
                it.copy(
                    status = "cancelled",
                    errorMessage = "已取消上传 / Upload cancelled",
                    canRetry = true,
                    canCancel = false,
                )
            }
        }
    }

    private fun launchRecord(record: UploadTaskRecord) {
        val token = tokenProvider(record.peer.nodeId)
        if (token.isNullOrBlank()) {
            updateItem(record.id) {
                it.copy(
                    status = "failed",
                    errorMessage = "缺少节点设备凭据 / Missing device credential",
                    canRetry = true,
                    canCancel = false,
                )
            }
            return
        }

        val job = scope.launch {
            updateItem(record.id) {
                it.copy(status = "uploading", errorMessage = null, canRetry = false, canCancel = true)
            }
            try {
                val res = apiClient.uploadFileChunked(
                    endpoint = record.peer.endpoint,
                    deviceToken = token,
                    fileName = record.fileName,
                    targetDir = record.targetDir,
                    sizeBytes = record.sizeBytes,
                    openStream = { openUriStream(record.uriString) },
                    onUploadStarted = { _, targetPath ->
                        updateItem(record.id) { it.copy(targetPath = targetPath) }
                    },
                    onProgress = { uploaded, total ->
                        val pct = if (total > 0L) ((uploaded * 100L) / total).toInt().coerceIn(0, 100) else 0
                        updateItem(record.id) {
                            it.copy(
                                uploadedBytes = uploaded,
                                totalBytes = total,
                                progressPercent = pct,
                                status = "uploading",
                            )
                        }
                    },
                )
                res.onSuccess { done ->
                    updateItem(record.id) {
                        it.copy(
                            progressPercent = 100,
                            uploadedBytes = done.sizeBytes,
                            totalBytes = done.sizeBytes,
                            status = "completed",
                            targetPath = done.path,
                            errorMessage = null,
                            canRetry = false,
                            canCancel = false,
                        )
                    }
                    onCompletedCallback(record.targetDir)
                }.onFailure { err ->
                    updateItem(record.id) {
                        it.copy(
                            status = "failed",
                            errorMessage = err.message ?: "上传失败 / Upload failed",
                            canRetry = true,
                            canCancel = false,
                        )
                    }
                }
            } catch (cancel: CancellationException) {
                updateItem(record.id) {
                    it.copy(
                        status = "cancelled",
                        errorMessage = "已取消上传 / Upload cancelled",
                        canRetry = true,
                        canCancel = false,
                    )
                }
                throw cancel
            } finally {
                jobs.remove(record.id)
            }
        }
        jobs[record.id] = job
    }

    private fun updateItem(uploadId: String, transform: (UploadTransferPlaceholder) -> UploadTransferPlaceholder) {
        _uploads.update { list ->
            list.map { if (it.id == uploadId) transform(it) else it }
        }
    }
}
