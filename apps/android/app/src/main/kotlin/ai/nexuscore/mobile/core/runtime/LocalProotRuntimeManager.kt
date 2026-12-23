package ai.nexuscore.mobile.core.runtime

import android.content.Context
import ai.nexuscore.mobile.core.models.LocalComponentArtifact
import ai.nexuscore.mobile.core.models.LocalComponentKind
import ai.nexuscore.mobile.core.models.LocalComponentRuntimeState
import ai.nexuscore.mobile.core.models.LocalDownloadPhase
import ai.nexuscore.mobile.core.models.LocalEngineStatus
import ai.nexuscore.mobile.core.models.LocalRuntimeManifest
import ai.nexuscore.mobile.core.models.LocalRuntimeState
import ai.nexuscore.mobile.core.models.RuntimeMode
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.TimeUnit

/**
 * 持久化偏好接口（生产环境使用 SharedPreferences，单测可注入内存实现）。
 */
interface LocalRuntimePrefs {
    fun getString(key: String, default: String): String
    fun putString(key: String, value: String)
    fun getBoolean(key: String, default: Boolean): Boolean
    fun putBoolean(key: String, value: Boolean)
}

class InMemoryLocalRuntimePrefs : LocalRuntimePrefs {
    private val strings = mutableMapOf<String, String>()
    private val booleans = mutableMapOf<String, Boolean>()
    override fun getString(key: String, default: String): String = strings[key] ?: default
    override fun putString(key: String, value: String) { strings[key] = value }
    override fun getBoolean(key: String, default: Boolean): Boolean = booleans[key] ?: default
    override fun putBoolean(key: String, value: Boolean) { booleans[key] = value }
}

class SharedPrefsLocalRuntimePrefs(context: Context) : LocalRuntimePrefs {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    override fun getString(key: String, default: String): String = prefs.getString(key, default) ?: default
    override fun putString(key: String, value: String) { prefs.edit().putString(key, value).apply() }
    override fun getBoolean(key: String, default: Boolean): Boolean = prefs.getBoolean(key, default)
    override fun putBoolean(key: String, value: Boolean) { prefs.edit().putBoolean(key, value).apply() }

    companion object {
        private const val PREFS_NAME = "nexuscore_local_runtime"
    }
}

data class LocalExecOutcome(
    val exitCode: Int,
    val stdout: String,
    val stderr: String,
)

/**
 * PRoot 容器进程启动与命令执行抽象。
 * 诚实原则：若真机缺少 proot 二进制或系统限制阻止 exec，必须返回失败并说明原因，绝不 mock 伪造容器运行。
 */
interface ProotProcessRunner {
    fun isProotBinaryAvailable(): Boolean
    fun startEngine(rootfsFile: File, coreFile: File): Result<Unit>
    fun stopEngine()
    fun execCommand(command: String): Result<LocalExecOutcome>
}

class AndroidProotProcessRunner(
    private val baseDir: File,
    private val nativeLibDir: File?,
) : ProotProcessRunner {
    private fun findProotBinary(): File? {
        val candidates = buildList {
            if (nativeLibDir != null) add(File(nativeLibDir, "libproot.so"))
            add(File(baseDir, "bin/proot"))
        }
        return candidates.firstOrNull { it.exists() && it.isFile && it.canExecute() }
    }

    override fun isProotBinaryAvailable(): Boolean = findProotBinary() != null

    override fun startEngine(rootfsFile: File, coreFile: File): Result<Unit> {
        val proot = findProotBinary()
            ?: return Result.failure(
                IllegalStateException(
                    "未检测到可执行的 proot 二进制（libproot.so / bin/proot），真机容器尚未预置或未验证 / proot binary not available",
                ),
            )
        if (!rootfsFile.exists() || !coreFile.exists()) {
            return Result.failure(
                IllegalStateException("缺少已校验的系统包或核心组件 / Missing verified rootfs or core artifact"),
            )
        }
        // 在无真实 rootfs 解包与 proot 适配的情况下，绝不假装引擎已启动。
        return Result.failure(
            IllegalStateException(
                "已检测到 ${proot.name}，但当前版本尚未在 Android 真机完成 PRoot 解包与容器守护进程验证（未验证项）/ PRoot container launch not yet verified on device",
            ),
        )
    }

    override fun stopEngine() {
        // 当前无常驻模拟进程可停止。
    }

    override fun execCommand(command: String): Result<LocalExecOutcome> = Result.failure(
        IllegalStateException("本地 PRoot 容器尚未启动或未验证，无法执行命令 / Local PRoot container is not running"),
    )
}

/**
 * 阶段 2：PRoot 本地运行骨架管理器。
 *
 * 硬性不变量：
 * 1. **远程模式（REMOTE_DESKTOP / REMOTE_SERVER / UNSELECTED）绝不发起任何网络请求或下载！**
 * 2. 发现更新仅提醒用户并标记 `updateAvailable=true`，**绝不自动下载或替换**；
 * 3. 支持 `.part` 断点续传（HTTP Range）、实时字节进度、取消保留断点、SHA-256 严格校验；
 * 4. 校验失败或下载中断时保留既有可用版本（`previousVersionStillRunnable=true`）并进入可恢复失败态；
 * 5. 默认 `autoStartOnLaunch=true`，可配置并持久化。
 */
class LocalProotRuntimeManager(
    private val storageDir: File,
    private val prefs: LocalRuntimePrefs,
    private val runtimeModeProvider: () -> RuntimeMode,
    private val processRunner: ProotProcessRunner,
    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build(),
    private val json: Json = Json { ignoreUnknownKeys = true },
) {
    private val componentsDir = File(storageDir, "components").apply { mkdirs() }
    private var lastManifest: LocalRuntimeManifest? = null
    private var activeDownloadJob: Job? = null

    private val _state = MutableStateFlow(loadInitialState())
    val state: StateFlow<LocalRuntimeState> = _state.asStateFlow()

    private fun loadInitialState(): LocalRuntimeState {
        val rootfsVersion = prefs.getString(KEY_ROOTFS_VERSION, "").ifBlank { null }
        val coreVersion = prefs.getString(KEY_CORE_VERSION, "").ifBlank { null }
        val autoStart = prefs.getBoolean(KEY_AUTO_START, true)
        val manifestUrl = prefs.getString(KEY_MANIFEST_URL, "")
        val hasProot = processRunner.isProotBinaryAvailable()
        val bothInstalled = rootfsVersion != null && coreVersion != null
        val initialEngineStatus = when {
            !bothInstalled -> LocalEngineStatus.NOT_INSTALLED
            !hasProot -> LocalEngineStatus.ENGINE_UNAVAILABLE
            else -> LocalEngineStatus.STOPPED
        }
        return LocalRuntimeState(
            manifestUrl = manifestUrl,
            autoStartOnLaunch = autoStart,
            engineStatus = initialEngineStatus,
            engineMessage = when (initialEngineStatus) {
                LocalEngineStatus.NOT_INSTALLED -> "尚未安装系统包与核心（远程模式可永久不安装） / Not installed"
                LocalEngineStatus.ENGINE_UNAVAILABLE -> "组件已记录但缺少 proot 二进制 / proot binary missing"
                else -> "本地引擎已停止 / Engine stopped"
            },
            rootfs = LocalComponentRuntimeState(
                kind = LocalComponentKind.ROOTFS,
                installedVersion = rootfsVersion,
                hasPartialResumeFile = partFile(LocalComponentKind.ROOTFS).exists(),
            ),
            core = LocalComponentRuntimeState(
                kind = LocalComponentKind.CORE,
                installedVersion = coreVersion,
                hasPartialResumeFile = partFile(LocalComponentKind.CORE).exists(),
            ),
            prootBinaryDetected = hasProot,
        )
    }

    fun setManifestUrl(url: String) {
        val clean = url.trim()
        prefs.putString(KEY_MANIFEST_URL, clean)
        _state.update { it.copy(manifestUrl = clean, lastCheckError = null) }
    }

    fun setAutoStartOnLaunch(enabled: Boolean) {
        prefs.putBoolean(KEY_AUTO_START, enabled)
        _state.update { it.copy(autoStartOnLaunch = enabled) }
    }

    fun onAppStartedIfLocal() {
        if (runtimeModeProvider() != RuntimeMode.LOCAL_PROOT) return
        if (!_state.value.autoStartOnLaunch) return
        startEngine()
    }

    /** 检查更新（仅在 LOCAL_PROOT 模式下执行；发现更新不会自动下载）。 */
    suspend fun checkForUpdates(manifestUrlOverride: String? = null): Result<LocalRuntimeManifest> {
        if (runtimeModeProvider() != RuntimeMode.LOCAL_PROOT) {
            val err = IllegalStateException("远程模式下禁止检查或下载 PRoot 组件 / PRoot checks blocked in remote mode")
            return Result.failure(err)
        }
        val url = (manifestUrlOverride ?: _state.value.manifestUrl).trim()
        if (url.isEmpty() || (!url.startsWith("https://") && !url.startsWith("http://"))) {
            val msg = "请先配置有效的组件清单 URL（http/https）/ Configure a valid manifest URL first"
            _state.update { it.copy(checkingUpdates = false, lastCheckError = msg) }
            return Result.failure(IllegalArgumentException(msg))
        }
        if (manifestUrlOverride != null) {
            prefs.putString(KEY_MANIFEST_URL, url)
        }
        _state.update { it.copy(manifestUrl = url, checkingUpdates = true, lastCheckError = null) }

        return withContext(Dispatchers.IO) {
            runCatching {
                val req = Request.Builder().url(url).get().build()
                httpClient.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) {
                        error("清单请求失败（HTTP ${resp.code}）/ Manifest fetch failed (HTTP ${resp.code})")
                    }
                    val body = resp.body?.string().orEmpty()
                    json.decodeFromString(LocalRuntimeManifest.serializer(), body)
                }
            }.onSuccess { manifest ->
                lastManifest = manifest
                _state.update { current ->
                    current.copy(
                        checkingUpdates = false,
                        lastCheckError = null,
                        rootfs = applyManifest(current.rootfs, manifest.rootfs),
                        core = applyManifest(current.core, manifest.core),
                    )
                }
            }.onFailure { err ->
                _state.update {
                    it.copy(
                        checkingUpdates = false,
                        lastCheckError = err.message ?: "检查更新失败 / Update check failed",
                    )
                }
            }
        }
    }

    private fun applyManifest(
        existing: LocalComponentRuntimeState,
        artifact: LocalComponentArtifact?,
    ): LocalComponentRuntimeState {
        if (artifact == null) return existing
        val hasUpdate = existing.installedVersion != artifact.version
        return existing.copy(
            availableVersion = artifact.version,
            updateAvailable = hasUpdate,
            totalBytes = if (artifact.sizeBytes > 0L) artifact.sizeBytes else existing.totalBytes,
            downloadPhase = if (hasUpdate) LocalDownloadPhase.UPDATE_AVAILABLE else LocalDownloadPhase.INSTALLED,
            lastError = null,
        )
    }

    /** 由用户显式确认后才启动下载与安装（支持 .part 断点续传与 SHA-256 校验）。 */
    suspend fun downloadAndInstall(
        kind: LocalComponentKind,
        artifactOverride: LocalComponentArtifact? = null,
    ): Result<Unit> {
        if (runtimeModeProvider() != RuntimeMode.LOCAL_PROOT) {
            return Result.failure(
                IllegalStateException("远程模式下禁止下载 PRoot 系统包或核心 / Downloads strictly disabled in remote mode"),
            )
        }
        val artifact = artifactOverride ?: when (kind) {
            LocalComponentKind.ROOTFS -> lastManifest?.rootfs
            LocalComponentKind.CORE -> lastManifest?.core
        } ?: return Result.failure(
            IllegalStateException("尚未获取到 ${kind.labelZh} 的可用清单信息，请先检查更新 / Fetch manifest first"),
        )

        if (!artifact.sha256.matches(Regex("^[0-9a-fA-F]{64}$"))) {
            return Result.failure(IllegalArgumentException("清单缺少合法 64 位 SHA-256 校验值 / Invalid SHA-256 checksum"))
        }

        val currentInstalled = componentState(kind).installedVersion
        val previousStillRunnable = currentInstalled != null && installedFile(kind).exists()
        val tempPart = partFile(kind)
        val metaFile = partMetaFile(kind)
        val expectedMeta = "${artifact.version}\n${artifact.url}"
        val finalFile = installedFile(kind)

        activeDownloadJob = currentCoroutineContext()[Job]

        return withContext(Dispatchers.IO) {
            try {
                // 若残留断点文件不属于同一版本/URL，先清理，避免跨版本拼接字节
                if (tempPart.exists() && metaFile.exists()) {
                    val existingMeta = runCatching { metaFile.readText() }.getOrDefault("")
                    if (existingMeta != expectedMeta) {
                        tempPart.delete()
                        metaFile.delete()
                    }
                }
                val existingBytes = if (tempPart.exists()) tempPart.length() else 0L
                runCatching { metaFile.writeText(expectedMeta) }
                val reqBuilder = Request.Builder().url(artifact.url).get()
                if (existingBytes > 0L) {
                    reqBuilder.header("Range", "bytes=$existingBytes-")
                }
                updateComponent(kind) {
                    it.copy(
                        availableVersion = artifact.version,
                        downloadPhase = LocalDownloadPhase.DOWNLOADING,
                        downloadedBytes = existingBytes,
                        totalBytes = artifact.sizeBytes,
                        hasPartialResumeFile = tempPart.exists(),
                        lastError = null,
                        previousVersionStillRunnable = previousStillRunnable,
                    )
                }

                httpClient.newCall(reqBuilder.build()).execute().use { resp ->
                    if (!resp.isSuccessful && resp.code != 416) {
                        error("下载失败（HTTP ${resp.code}）/ Download failed (HTTP ${resp.code})")
                    }

                    val append = resp.code == 206 && existingBytes > 0L
                    var downloaded = if (append) existingBytes else 0L
                    val body = resp.body
                    val contentLen = body?.contentLength() ?: -1L
                    val total = when {
                        artifact.sizeBytes > 0L -> artifact.sizeBytes
                        contentLen > 0L && append -> existingBytes + contentLen
                        contentLen > 0L -> contentLen
                        else -> 0L
                    }

                    if (resp.code != 416 && body != null) {
                        FileOutputStream(tempPart, append).use { out ->
                            body.byteStream().use { input ->
                                val buf = ByteArray(16 * 1024)
                                while (true) {
                                    currentCoroutineContext().ensureActive()
                                    val n = input.read(buf)
                                    if (n == -1) break
                                    out.write(buf, 0, n)
                                    downloaded += n
                                    updateComponent(kind) {
                                        it.copy(
                                            downloadedBytes = downloaded,
                                            totalBytes = total,
                                            hasPartialResumeFile = true,
                                        )
                                    }
                                }
                            }
                        }
                    } else if (resp.code == 416) {
                        downloaded = tempPart.length()
                    }

                    updateComponent(kind) {
                        it.copy(
                            downloadPhase = LocalDownloadPhase.VERIFYING,
                            downloadedBytes = downloaded,
                            totalBytes = if (total > 0L) total else downloaded,
                        )
                    }

                    val actualSha = computeSha256(tempPart)
                    val expectedSha = artifact.sha256.lowercase(Locale.ROOT)
                    if (actualSha != expectedSha) {
                        // 校验不通过删除损坏的 .part 与元数据，保留原有可用版本！
                        tempPart.delete()
                        metaFile.delete()
                        val msg = buildString {
                            append("SHA-256 校验失败（期望 ${expectedSha.take(12)}…，实际 ${actualSha.take(12)}…）。")
                            if (previousStillRunnable) {
                                append("已保留原版本 $currentInstalled，可继续使用。")
                            } else {
                                append("请重新下载。")
                            }
                        }
                        updateComponent(kind) {
                            it.copy(
                                downloadPhase = LocalDownloadPhase.FAILED_RECOVERABLE,
                                downloadedBytes = 0L,
                                hasPartialResumeFile = false,
                                lastError = msg,
                                previousVersionStillRunnable = previousStillRunnable,
                            )
                        }
                        return@withContext Result.failure(IllegalStateException(msg))
                    }

                    // 原子替换：仅校验通过后才覆盖正式组件文件
                    if (finalFile.exists() && !finalFile.delete()) {
                        error("无法替换旧组件文件 / Cannot replace existing artifact")
                    }
                    if (!tempPart.renameTo(finalFile)) {
                        tempPart.copyTo(finalFile, overwrite = true)
                        tempPart.delete()
                    }
                    metaFile.delete()

                    prefs.putString(versionKey(kind), artifact.version)
                    updateComponent(kind) {
                        it.copy(
                            installedVersion = artifact.version,
                            availableVersion = artifact.version,
                            updateAvailable = false,
                            downloadPhase = LocalDownloadPhase.INSTALLED,
                            downloadedBytes = finalFile.length(),
                            totalBytes = finalFile.length(),
                            hasPartialResumeFile = false,
                            lastError = null,
                            previousVersionStillRunnable = true,
                        )
                    }
                    refreshEngineAvailability()
                    Result.success(Unit)
                }
            } catch (cancel: CancellationException) {
                updateComponent(kind) {
                    it.copy(
                        downloadPhase = LocalDownloadPhase.CANCELLED,
                        hasPartialResumeFile = tempPart.exists(),
                        lastError = "已取消下载（保留断点，可恢复）/ Download cancelled (resumable)",
                        previousVersionStillRunnable = previousStillRunnable,
                    )
                }
                throw cancel
            } catch (err: Throwable) {
                val msg = buildString {
                    append("下载失败：${err.message ?: err.javaClass.simpleName}。")
                    if (tempPart.exists()) append("已保留断点文件，可继续恢复。")
                    if (previousStillRunnable) append("当前已安装版本 $currentInstalled 仍保留。")
                }
                updateComponent(kind) {
                    it.copy(
                        downloadPhase = LocalDownloadPhase.FAILED_RECOVERABLE,
                        hasPartialResumeFile = tempPart.exists(),
                        lastError = msg,
                        previousVersionStillRunnable = previousStillRunnable,
                    )
                }
                Result.failure(err)
            } finally {
                activeDownloadJob = null
            }
        }
    }

    fun cancelDownload() {
        activeDownloadJob?.cancel()
        activeDownloadJob = null
    }

    fun startEngine(): Result<Unit> {
        if (runtimeModeProvider() != RuntimeMode.LOCAL_PROOT) {
            return Result.failure(IllegalStateException("当前为远程模式，不会启动本地引擎 / Remote mode active"))
        }
        val rootfs = installedFile(LocalComponentKind.ROOTFS)
        val core = installedFile(LocalComponentKind.CORE)
        if (!rootfs.exists() || !core.exists()) {
            val msg = "尚未完成系统包与核心安装，无法启动本地引擎 / Rootfs or core not installed"
            _state.update { it.copy(engineStatus = LocalEngineStatus.NOT_INSTALLED, engineMessage = msg) }
            return Result.failure(IllegalStateException(msg))
        }
        _state.update { it.copy(engineStatus = LocalEngineStatus.STARTING, engineMessage = "正在尝试启动本地引擎…") }
        val res = processRunner.startEngine(rootfs, core)
        res.onSuccess {
            _state.update { it.copy(engineStatus = LocalEngineStatus.RUNNING, engineMessage = "本地 PRoot 引擎运行中 / Running") }
        }.onFailure { err ->
            val status = if (processRunner.isProotBinaryAvailable()) {
                LocalEngineStatus.FAILED
            } else {
                LocalEngineStatus.ENGINE_UNAVAILABLE
            }
            _state.update {
                it.copy(
                    engineStatus = status,
                    engineMessage = err.message ?: "启动本地引擎失败 / Engine start failed",
                    prootBinaryDetected = processRunner.isProotBinaryAvailable(),
                )
            }
        }
        return res
    }

    fun stopEngine() {
        processRunner.stopEngine()
        refreshEngineAvailability()
    }

    fun execCommand(command: String): Result<LocalExecOutcome> {
        if (_state.value.engineStatus != LocalEngineStatus.RUNNING) {
            return Result.failure(
                IllegalStateException(
                    _state.value.engineMessage ?: "本地 PRoot 引擎未运行，无法执行命令 / Local engine not running",
                ),
            )
        }
        return processRunner.execCommand(command)
    }

    private fun refreshEngineAvailability() {
        val hasBoth = installedFile(LocalComponentKind.ROOTFS).exists() &&
            installedFile(LocalComponentKind.CORE).exists()
        val hasProot = processRunner.isProotBinaryAvailable()
        val status = when {
            !hasBoth -> LocalEngineStatus.NOT_INSTALLED
            !hasProot -> LocalEngineStatus.ENGINE_UNAVAILABLE
            else -> LocalEngineStatus.STOPPED
        }
        _state.update {
            it.copy(
                engineStatus = status,
                prootBinaryDetected = hasProot,
                engineMessage = when (status) {
                    LocalEngineStatus.NOT_INSTALLED -> "请先下载系统包与核心 / Download rootfs and core first"
                    LocalEngineStatus.ENGINE_UNAVAILABLE -> "组件校验通过，但设备未预置 proot 二进制 / Components verified; proot binary absent"
                    else -> "组件已就绪，可手动启动或随应用自启 / Components ready"
                },
            )
        }
    }

    private fun installedFile(kind: LocalComponentKind): File = File(componentsDir, "${kind.id}.bin")
    private fun partFile(kind: LocalComponentKind): File = File(componentsDir, "${kind.id}.part")
    private fun partMetaFile(kind: LocalComponentKind): File = File(componentsDir, "${kind.id}.part.meta")
    private fun versionKey(kind: LocalComponentKind): String = "version_${kind.id}"

    private fun componentState(kind: LocalComponentKind): LocalComponentRuntimeState = when (kind) {
        LocalComponentKind.ROOTFS -> _state.value.rootfs
        LocalComponentKind.CORE -> _state.value.core
    }

    private fun updateComponent(
        kind: LocalComponentKind,
        transform: (LocalComponentRuntimeState) -> LocalComponentRuntimeState,
    ) {
        _state.update { current ->
            when (kind) {
                LocalComponentKind.ROOTFS -> current.copy(rootfs = transform(current.rootfs))
                LocalComponentKind.CORE -> current.copy(core = transform(current.core))
            }
        }
    }

    private fun computeSha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buf = ByteArray(16 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n == -1) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    companion object {
        private const val KEY_AUTO_START = "auto_start_on_launch"
        private const val KEY_MANIFEST_URL = "manifest_url"
        private const val KEY_ROOTFS_VERSION = "version_rootfs"
        private const val KEY_CORE_VERSION = "version_core"

        fun create(context: Context, runtimeModeProvider: () -> RuntimeMode): LocalProotRuntimeManager {
            val appCtx = context.applicationContext
            val runtimeDir = File(appCtx.filesDir, "proot-runtime").apply { mkdirs() }
            val nativeLibDir = appCtx.applicationInfo.nativeLibraryDir?.let { File(it) }
            return LocalProotRuntimeManager(
                storageDir = runtimeDir,
                prefs = SharedPrefsLocalRuntimePrefs(appCtx),
                runtimeModeProvider = runtimeModeProvider,
                processRunner = AndroidProotProcessRunner(runtimeDir, nativeLibDir),
            )
        }
    }
}
