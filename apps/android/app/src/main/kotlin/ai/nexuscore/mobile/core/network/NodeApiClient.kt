package ai.nexuscore.mobile.core.network

import ai.nexuscore.mobile.core.models.NODE_PAIR_POLL_TOKEN_HEADER
import ai.nexuscore.mobile.core.models.PairRequestPayload
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.TimeUnit

/**
 * 节点配对与版本化 HTTP RPC 客户端（对接桌面端 /api/v1/node-rpc/ 下各接口）。
 */
class NodeApiClient(
    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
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
}
