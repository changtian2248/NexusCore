package ai.nexuscore.mobile.core.network

import ai.nexuscore.mobile.core.models.ApprovalSummary
import ai.nexuscore.mobile.core.models.FileEntryPlaceholder
import ai.nexuscore.mobile.core.models.NODE_PAIR_POLL_TOKEN_HEADER
import ai.nexuscore.mobile.core.models.PairRequestPayload
import ai.nexuscore.mobile.core.models.RemoteFilePreview
import ai.nexuscore.mobile.core.models.SessionSummary
import ai.nexuscore.mobile.core.models.TaskSummary
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.InputStream
import java.security.MessageDigest
import java.util.Base64
import java.util.Locale
import java.util.concurrent.TimeUnit

data class TerminalExecResult(
    val exitCode: Int,
    val stdout: String,
    val stderr: String,
    val timedOut: Boolean,
    val truncated: Boolean,
    val cwd: String,
)

data class FileUploadCompleteResult(
    val uploadId: String,
    val path: String,
    val sizeBytes: Long,
    val sha256: String,
)

/**
 * 节点配对与版本化 HTTP RPC 客户端（对接桌面端 /api/v1/node-rpc/ 下各接口）。
 */
class NodeApiClient(
    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build(),
    private val json: Json = Json { ignoreUnknownKeys = true; encodeDefaults = true },
) {
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    suspend fun submitPairRequest(endpoint: String, payload: PairRequestPayload): Result<JsonObject> =
        withContext(Dispatchers.IO) {
            runCatching {
                val body = json.encodeToString(payload).toRequestBody(jsonMediaType)
                val request = Request.Builder()
                    .url("${endpoint.trimEnd('/')}/api/v1/node-rpc/pair/request")
                    .post(body)
                    .build()
                httpClient.newCall(request).execute().use { response ->
                    val text = response.body?.string().orEmpty()
                    if (!response.isSuccessful) {
                        error("配对请求失败（HTTP ${response.code}）：$text")
                    }
                    json.parseToJsonElement(text).jsonObject
                }
            }
        }

    suspend fun pollPairStatus(
        endpoint: String,
        requestId: String,
        pollToken: String,
    ): Result<JsonObject> = withContext(Dispatchers.IO) {
        runCatching {
            val request = Request.Builder()
                .url("${endpoint.trimEnd('/')}/api/v1/node-rpc/pair/status/$requestId")
                .header(NODE_PAIR_POLL_TOKEN_HEADER, pollToken)
                .get()
                .build()
            httpClient.newCall(request).execute().use { response ->
                val text = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    error("查询配对状态失败（HTTP ${response.code}）：$text")
                }
                json.parseToJsonElement(text).jsonObject
            }
        }
    }

    suspend fun callRpc(
        endpoint: String,
        deviceToken: String,
        method: String,
        paramsJson: String = "{}",
    ): Result<JsonObject> = withContext(Dispatchers.IO) {
        runCatching {
            val paramsElement = json.parseToJsonElement(paramsJson)
            val payload = buildJsonObject {
                put("v", 1)
                put("method", method)
                put("params", paramsElement)
            }.toString()
            val request = Request.Builder()
                .url("${endpoint.trimEnd('/')}/api/v1/node-rpc/call")
                .header("Authorization", "Bearer $deviceToken")
                .post(payload.toRequestBody(jsonMediaType))
                .build()
            httpClient.newCall(request).execute().use { response ->
                val text = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    error("节点 RPC $method 失败（HTTP ${response.code}）：$text")
                }
                json.parseToJsonElement(text).jsonObject
            }
        }
    }

    /** 校验 RPC 信封 `ok` 字段，若为 `rpc.error` 则返回包含错误码与消息的失败 Result。 */
    suspend fun callRpcResult(
        endpoint: String,
        deviceToken: String,
        method: String,
        params: JsonObject = JsonObject(emptyMap()),
    ): Result<JsonObject> {
        val raw = callRpc(endpoint, deviceToken, method, params.toString())
        return raw.mapCatching { frame ->
            val ok = frame["ok"]?.jsonPrimitive?.booleanOrNull ?: false
            if (!ok) {
                val errObj = frame["error"]?.jsonObject
                val code = errObj?.get("code")?.jsonPrimitive?.content ?: "rpc_error"
                val message = errObj?.get("message")?.jsonPrimitive?.content ?: "未知 RPC 错误"
                error("$code: $message")
            }
            frame["result"]?.jsonObject ?: JsonObject(emptyMap())
        }
    }

    suspend fun listFiles(
        endpoint: String,
        deviceToken: String,
        path: String = "",
    ): Result<List<FileEntryPlaceholder>> = callRpcResult(
        endpoint = endpoint,
        deviceToken = deviceToken,
        method = "files.list",
        params = buildJsonObject { put("path", path) },
    ).map { result ->
        result["entries"]?.jsonArray?.mapNotNull { elem ->
            val obj = elem.jsonObject
            val name = obj["name"]?.jsonPrimitive?.content ?: return@mapNotNull null
            val entryPath = obj["path"]?.jsonPrimitive?.content ?: name
            val isDir = obj["is_directory"]?.jsonPrimitive?.booleanOrNull ?: false
            val sizeBytes = obj["size_bytes"]?.jsonPrimitive?.longOrNull ?: 0L
            FileEntryPlaceholder(
                name = name,
                path = entryPath,
                isDirectory = isDir,
                sizeLabel = if (isDir) "目录" else formatBytes(sizeBytes),
                sizeBytes = sizeBytes,
                modifiedAt = obj["modified_at"]?.jsonPrimitive?.content,
            )
        }.orEmpty()
    }

    suspend fun readFilePreview(
        endpoint: String,
        deviceToken: String,
        path: String,
        maxBytes: Int = 256 * 1024,
    ): Result<RemoteFilePreview> = callRpcResult(
        endpoint = endpoint,
        deviceToken = deviceToken,
        method = "files.read",
        params = buildJsonObject {
            put("path", path)
            put("max_bytes", maxBytes)
        },
    ).map { result ->
        RemoteFilePreview(
            path = result["path"]?.jsonPrimitive?.content ?: path,
            sizeBytes = result["size_bytes"]?.jsonPrimitive?.longOrNull ?: 0L,
            previewable = result["previewable"]?.jsonPrimitive?.booleanOrNull ?: false,
            content = result["content"]?.jsonPrimitive?.content,
            reason = result["reason"]?.jsonPrimitive?.content,
        )
    }

    suspend fun createDirectory(
        endpoint: String,
        deviceToken: String,
        path: String,
    ): Result<String> = callRpcResult(
        endpoint = endpoint,
        deviceToken = deviceToken,
        method = "files.mkdir",
        params = buildJsonObject { put("path", path) },
    ).map { it["path"]?.jsonPrimitive?.content ?: path }

    suspend fun deleteFile(
        endpoint: String,
        deviceToken: String,
        path: String,
    ): Result<String> = callRpcResult(
        endpoint = endpoint,
        deviceToken = deviceToken,
        method = "files.delete",
        params = buildJsonObject { put("path", path) },
    ).map { it["path"]?.jsonPrimitive?.content ?: path }

    suspend fun cancelUpload(
        endpoint: String,
        deviceToken: String,
        uploadId: String,
    ): Result<Unit> = callRpcResult(
        endpoint = endpoint,
        deviceToken = deviceToken,
        method = "files.upload.cancel",
        params = buildJsonObject { put("upload_id", uploadId) },
    ).map { Unit }

    /**
     * 分块流式上传文件：支持实时进度回调、SHA-256 端到端校验与取消时清理远端临时文件。
     */
    suspend fun uploadFileChunked(
        endpoint: String,
        deviceToken: String,
        fileName: String,
        targetDir: String,
        sizeBytes: Long,
        openStream: () -> InputStream,
        onUploadStarted: (uploadId: String, targetPath: String) -> Unit = { _, _ -> },
        onProgress: (uploadedBytes: Long, totalBytes: Long) -> Unit = { _, _ -> },
    ): Result<FileUploadCompleteResult> = withContext(Dispatchers.IO) {
        var uploadId: String? = null
        try {
            val initResult = callRpcResult(
                endpoint = endpoint,
                deviceToken = deviceToken,
                method = "files.upload.init",
                params = buildJsonObject {
                    put("file_name", fileName)
                    put("target_dir", targetDir)
                    put("size_bytes", sizeBytes)
                },
            ).getOrThrow()

            val activeUploadId = initResult["upload_id"]?.jsonPrimitive?.content
                ?: error("服务端未返回 upload_id")
            uploadId = activeUploadId
            val chunkSize = (initResult["chunk_size_bytes"]?.jsonPrimitive?.intOrNull ?: 256 * 1024)
                .coerceIn(1024, 512 * 1024)
            val targetPath = initResult["target_path"]?.jsonPrimitive?.content ?: fileName
            onUploadStarted(activeUploadId, targetPath)

            val digest = MessageDigest.getInstance("SHA-256")
            var offset = 0L
            val encoder = Base64.getEncoder()

            openStream().use { stream ->
                val buffer = ByteArray(chunkSize)
                while (true) {
                    currentCoroutineContext().ensureActive()
                    val read = stream.read(buffer)
                    if (read == -1) break
                    val slice = if (read == buffer.size) buffer else buffer.copyOf(read)
                    digest.update(slice)
                    val encoded = encoder.encodeToString(slice)
                    callRpcResult(
                        endpoint = endpoint,
                        deviceToken = deviceToken,
                        method = "files.upload.chunk",
                        params = buildJsonObject {
                            put("upload_id", activeUploadId)
                            put("offset", offset)
                            put("data_base64", encoded)
                        },
                    ).getOrThrow()
                    offset += read
                    onProgress(offset, sizeBytes)
                }
            }

            currentCoroutineContext().ensureActive()
            val expectedSha = digest.digest().joinToString("") { "%02x".format(it) }
            val finish = callRpcResult(
                endpoint = endpoint,
                deviceToken = deviceToken,
                method = "files.upload.finish",
                params = buildJsonObject {
                    put("upload_id", activeUploadId)
                    put("sha256", expectedSha)
                },
            ).getOrThrow()

            Result.success(
                FileUploadCompleteResult(
                    uploadId = activeUploadId,
                    path = finish["path"]?.jsonPrimitive?.content ?: targetPath,
                    sizeBytes = finish["size_bytes"]?.jsonPrimitive?.longOrNull ?: offset,
                    sha256 = finish["sha256"]?.jsonPrimitive?.content ?: expectedSha,
                ),
            )
        } catch (cancel: CancellationException) {
            uploadId?.let { id ->
                withContext(NonCancellable) {
                    cancelUpload(endpoint, deviceToken, id)
                }
            }
            throw cancel
        } catch (err: Throwable) {
            uploadId?.let { id ->
                runCatching { cancelUpload(endpoint, deviceToken, id) }
            }
            Result.failure(err)
        }
    }

    suspend fun execTerminal(
        endpoint: String,
        deviceToken: String,
        command: String,
        cwd: String = "",
        permissionPreset: String = "workspace",
        timeoutMs: Int = 15_000,
    ): Result<TerminalExecResult> = callRpcResult(
        endpoint = endpoint,
        deviceToken = deviceToken,
        method = "terminal.exec",
        params = buildJsonObject {
            put("command", command)
            put("cwd", cwd)
            put("permission_preset", permissionPreset)
            put("timeout_ms", timeoutMs)
        },
    ).map { result ->
        TerminalExecResult(
            exitCode = result["exit_code"]?.jsonPrimitive?.intOrNull ?: -1,
            stdout = result["stdout"]?.jsonPrimitive?.content.orEmpty(),
            stderr = result["stderr"]?.jsonPrimitive?.content.orEmpty(),
            timedOut = result["timed_out"]?.jsonPrimitive?.booleanOrNull ?: false,
            truncated = result["truncated"]?.jsonPrimitive?.booleanOrNull ?: false,
            cwd = result["cwd"]?.jsonPrimitive?.content.orEmpty(),
        )
    }

    suspend fun listSessions(
        endpoint: String,
        deviceToken: String,
        nodeName: String,
    ): Result<List<SessionSummary>> = callRpcResult(endpoint, deviceToken, "sessions.list").map { result ->
        result["sessions"]?.jsonArray?.mapNotNull { elem ->
            val obj = elem.jsonObject
            SessionSummary(
                id = obj["id"]?.jsonPrimitive?.content ?: return@mapNotNull null,
                title = obj["title"]?.jsonPrimitive?.content ?: "未命名会话",
                nodeName = nodeName,
                harness = obj["harness"]?.jsonPrimitive?.content ?: "-",
                status = obj["status"]?.jsonPrimitive?.content ?: "unknown",
                updatedAt = obj["updated_at"]?.jsonPrimitive?.content.orEmpty(),
            )
        }.orEmpty()
    }

    suspend fun listTasks(
        endpoint: String,
        deviceToken: String,
        nodeName: String,
    ): Result<List<TaskSummary>> = callRpcResult(endpoint, deviceToken, "tasks.list").map { result ->
        result["tasks"]?.jsonArray?.mapNotNull { elem ->
            val obj = elem.jsonObject
            TaskSummary(
                id = obj["id"]?.jsonPrimitive?.content ?: return@mapNotNull null,
                title = obj["title"]?.jsonPrimitive?.content ?: "未命名任务",
                executionNode = nodeName,
                status = obj["status"]?.jsonPrimitive?.content ?: "unknown",
                priority = obj["priority"]?.jsonPrimitive?.intOrNull ?: 0,
            )
        }.orEmpty()
    }

    suspend fun listApprovals(
        endpoint: String,
        deviceToken: String,
        nodeName: String,
    ): Result<List<ApprovalSummary>> = callRpcResult(endpoint, deviceToken, "approvals.list").map { result ->
        result["items"]?.jsonArray?.mapNotNull { elem ->
            val obj = elem.jsonObject
            ApprovalSummary(
                id = obj["id"]?.jsonPrimitive?.content ?: return@mapNotNull null,
                kind = obj["kind"]?.jsonPrimitive?.content ?: "approval",
                title = obj["summary"]?.jsonPrimitive?.content ?: "待处理审批",
                sourceNode = nodeName,
                risk = obj["risk"]?.jsonPrimitive?.content ?: "medium",
                status = obj["status"]?.jsonPrimitive?.content ?: "pending",
            )
        }.orEmpty()
    }

    private fun formatBytes(bytes: Long): String {
        if (bytes < 1024L) return "$bytes B"
        val units = arrayOf("B", "KB", "MB", "GB")
        var v = bytes.toDouble()
        var idx = 0
        while (v >= 1024.0 && idx < units.lastIndex) {
            v /= 1024.0
            idx++
        }
        return String.format(Locale.US, "%.1f %s", v, units[idx])
    }
}
