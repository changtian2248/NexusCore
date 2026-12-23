package ai.nexuscore.mobile.core.runtime

import android.content.Context
import android.os.Build
import ai.nexuscore.mobile.core.models.InstalledArtifactMeta
import ai.nexuscore.mobile.core.models.LocalComponentArtifact
import ai.nexuscore.mobile.core.models.LocalComponentKind
import ai.nexuscore.mobile.core.models.LocalComponentRuntimeState
import ai.nexuscore.mobile.core.models.LocalDownloadPhase
import ai.nexuscore.mobile.core.models.LocalEngineStatus
import ai.nexuscore.mobile.core.models.LocalProotProbeReport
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
import java.time.Instant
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
    val timedOut: Boolean = false,
    val truncated: Boolean = false,
    val cwd: String = "/root",
)

data class LocalEngineSnapshot(
    val running: Boolean,
    val pid: Long? = null,
    val startedAtIso: String? = null,
    val lastExitCode: Int? = null,
    val logs: List<String> = emptyList(),
)

/**
 * PRoot 容器进程启动与命令执行抽象。
 * 诚实原则：若真机缺少 proot 二进制、rootfs 未解包或系统限制阻止 exec，
 * 必须返回失败并附带真实诊断信息，绝不 mock 伪造容器运行。
 */
interface ProotProcessRunner {
    fun isProotBinaryAvailable(): Boolean
    fun probe(rootfsFile: File, coreFile: File): LocalProotProbeReport = LocalProotProbeReport(
        prootBinaryDetected = isProotBinaryAvailable(),
        rootfsArchiveInstalled = rootfsFile.exists(),
        coreArchiveInstalled = coreFile.exists(),
        readyToLaunch = isProotBinaryAvailable() && rootfsFile.exists() && coreFile.exists(),
    )
    fun startEngine(rootfsFile: File, coreFile: File): Result<Unit>
    fun stopEngine()
    fun execCommand(command: String, timeoutMs: Long = DEFAULT_EXEC_TIMEOUT_MS): Result<LocalExecOutcome>
    fun snapshot(): LocalEngineSnapshot = LocalEngineSnapshot(running = false)

    companion object {
        const val DEFAULT_EXEC_TIMEOUT_MS = 15_000L
    }
}

/**
 * 真实 PRoot 进程启动器。
 * - 先调用 [LocalProotEnvironmentProbe] 核验 proot ELF、可执行权限、rootfs `/bin/sh`；
 * - 条件满足时真实拉起 `proot -r <rootfs> -w /root -b /dev -b /proc -b /sys /bin/sh`；
 * - 任一环节失败（缺失 `libproot.so`、W^X/SELinux `EACCES`、未解包等）诚实报错并写入日志环缓。
 */
class AndroidProotProcessRunner(
    private val baseDir: File,
    private val nativeLibDir: File?,
    private val supportedAbis: List<String> = defaultSupportedAbis(),
    private val sdkInt: Int = Build.VERSION.SDK_INT,
    private val clock: () -> String = { Instant.now().toString() },
) : ProotProcessRunner {
    @Volatile
    private var activeProcess: Process? = null

    @Volatile
    private var startedAtIso: String? = null

    @Volatile
    private var lastExitCode: Int? = null

    @Volatile
    private var currentProotPath: String? = null

    @Volatile
    private var currentLoaderPath: String? = null

    private val logsLock = Any()
    private val logRing = ArrayDeque<String>()

    private fun appendLog(line: String) {
        val stamped = "[${clock()}] $line"
        synchronized(logsLock) {
            logRing.addLast(stamped)
            while (logRing.size > MAX_LOG_LINES) {
                logRing.removeFirst()
            }
        }
    }

    private fun recentLogs(): List<String> = synchronized(logsLock) { logRing.toList() }

    private fun findLoaderBinary(): File? {
        val candidates = buildList {
            if (nativeLibDir != null) add(File(nativeLibDir, "libproot-loader.so"))
            add(File(baseDir, "bin/proot-loader"))
        }
        return candidates.firstOrNull { it.exists() && it.isFile }
    }

    override fun probe(rootfsFile: File, coreFile: File): LocalProotProbeReport =
        LocalProotEnvironmentProbe.probe(
            storageDir = baseDir,
            nativeLibDir = nativeLibDir,
            rootfsArchive = rootfsFile,
            coreArchive = coreFile,
            supportedAbis = supportedAbis,
            sdkInt = sdkInt,
        )

    override fun isProotBinaryAvailable(): Boolean {
        val candidates = buildList {
            if (nativeLibDir != null) add(File(nativeLibDir, "libproot.so"))
            add(File(baseDir, "bin/proot"))
        }
        return candidates.any { it.exists() && it.isFile && it.canExecute() && LocalProotEnvironmentProbe.hasElfMagic(it) }
    }

    override fun startEngine(rootfsFile: File, coreFile: File): Result<Unit> {
        stopEngine()
        val report = probe(rootfsFile, coreFile)
        if (!report.readyToLaunch || report.prootBinaryPath == null) {
            val msg = "${report.blockingReasonZh ?: "环境未就绪"} / ${report.blockingReasonEn ?: "Environment not ready"}"
            appendLog("probe failed: $msg")
            return Result.failure(IllegalStateException(msg))
        }

        val prootPath = report.prootBinaryPath
        val rootfsDir = File(baseDir, "rootfs")
        val tmpDir = File(baseDir, "proot-tmp").apply { mkdirs() }
        val loaderFile = findLoaderBinary()
        val cmd = buildProotShellArgs(prootPath, rootfsDir, "/root", interactive = true, command = null)

        return runCatching {
            appendLog("starting: ${cmd.joinToString(" ")}")
            val pb = ProcessBuilder(cmd)
            pb.directory(baseDir)
            pb.redirectErrorStream(true)
            pb.environment()["PROOT_TMP_DIR"] = tmpDir.absolutePath
            pb.environment()["HOME"] = "/root"
            pb.environment()["TERM"] = "xterm-256color"
            if (loaderFile != null) {
                pb.environment()["PROOT_LOADER"] = loaderFile.absolutePath
            }
            if (nativeLibDir != null) {
                val prev = pb.environment()["LD_LIBRARY_PATH"].orEmpty()
                pb.environment()["LD_LIBRARY_PATH"] =
                    if (prev.isBlank()) nativeLibDir.absolutePath else "${nativeLibDir.absolutePath}:$prev"
            }

            val proc = pb.start()
            // 短暂探测进程是否立即因 SELinux / W^X / 动态链接库缺失退出
            Thread.sleep(150L)
            if (!proc.isAlive) {
                val exit = proc.exitValue()
                lastExitCode = exit
                val snippet = runCatching {
                    proc.inputStream.readNBytes(2048).toString(Charsets.UTF_8).trim()
                }.getOrDefault("")
                val detail = "proot 进程启动后立即退出（exit=$exit）${if (snippet.isNotBlank()) "：$snippet" else ""}"
                appendLog(detail)
                error(detail)
            }

            activeProcess = proc
            startedAtIso = clock()
            lastExitCode = null
            currentProotPath = prootPath
            currentLoaderPath = loaderFile?.absolutePath
            appendLog("proot session alive (pid=${extractPid(proc) ?: "unknown"})")
        }.onFailure { err ->
            appendLog("start failed: ${err.message ?: err.javaClass.simpleName}")
        }
    }

    override fun stopEngine() {
        val proc = activeProcess ?: return
        activeProcess = null
        runCatching {
            proc.destroy()
            if (!proc.waitFor(800L, TimeUnit.MILLISECONDS)) {
                proc.destroyForcibly()
                proc.waitFor(500L, TimeUnit.MILLISECONDS)
            }
            lastExitCode = runCatching { proc.exitValue() }.getOrNull()
            appendLog("proot session stopped (exit=${lastExitCode ?: "killed"})")
        }.onFailure { err ->
            appendLog("stop warning: ${err.message}")
        }
        startedAtIso = null
    }

    override fun execCommand(command: String, timeoutMs: Long): Result<LocalExecOutcome> {
        val proc = activeProcess
        if (proc == null || !proc.isAlive) {
            if (proc != null) {
                lastExitCode = runCatching { proc.exitValue() }.getOrNull()
                activeProcess = null
                startedAtIso = null
            }
            return Result.failure(
                IllegalStateException("本地 PRoot 容器未运行（exit=${lastExitCode ?: "n/a"}）/ Local PRoot container is not running"),
            )
        }
        val prootPath = currentProotPath
            ?: return Result.failure(IllegalStateException("缺少已启动的 proot 路径 / Missing proot binary path"))
        val rootfsDir = File(baseDir, "rootfs")
        val tmpDir = File(baseDir, "proot-tmp").apply { mkdirs() }
        val cmd = buildProotShellArgs(prootPath, rootfsDir, "/root", interactive = false, command = command)

        return runCatching {
            val pb = ProcessBuilder(cmd)
            pb.directory(baseDir)
            pb.environment()["PROOT_TMP_DIR"] = tmpDir.absolutePath
            pb.environment()["HOME"] = "/root"
            currentLoaderPath?.let { pb.environment()["PROOT_LOADER"] = it }
            if (nativeLibDir != null) {
                val prev = pb.environment()["LD_LIBRARY_PATH"].orEmpty()
                pb.environment()["LD_LIBRARY_PATH"] =
                    if (prev.isBlank()) nativeLibDir.absolutePath else "${nativeLibDir.absolutePath}:$prev"
            }
            val child = pb.start()
            val stdoutBuf = java.io.ByteArrayOutputStream()
            val stderrBuf = java.io.ByteArrayOutputStream()
            var truncated = false

            val outThread = Thread {
                runCatching {
                    val buf = ByteArray(4096)
                    while (true) {
                        val n = child.inputStream.read(buf)
                        if (n == -1) break
                        if (stdoutBuf.size() < MAX_OUTPUT_BYTES) {
                            val keep = minOf(n, MAX_OUTPUT_BYTES - stdoutBuf.size())
                            stdoutBuf.write(buf, 0, keep)
                        }
                        if (stdoutBuf.size() >= MAX_OUTPUT_BYTES) truncated = true
                    }
                }
            }.apply { isDaemon = true; start() }

            val errThread = Thread {
                runCatching {
                    val buf = ByteArray(4096)
                    while (true) {
                        val n = child.errorStream.read(buf)
                        if (n == -1) break
                        if (stderrBuf.size() < MAX_OUTPUT_BYTES) {
                            val keep = minOf(n, MAX_OUTPUT_BYTES - stderrBuf.size())
                            stderrBuf.write(buf, 0, keep)
                        }
                        if (stderrBuf.size() >= MAX_OUTPUT_BYTES) truncated = true
                    }
                }
            }.apply { isDaemon = true; start() }

            val finished = child.waitFor(timeoutMs.coerceIn(1_000L, 60_000L), TimeUnit.MILLISECONDS)
            val timedOut = !finished
            if (timedOut) {
                child.destroyForcibly()
                child.waitFor(500L, TimeUnit.MILLISECONDS)
            }
            outThread.join(500L)
            errThread.join(500L)
            val exitCode = if (timedOut) -1 else child.exitValue()
            appendLog("exec exit=$exitCode timedOut=$timedOut cmd=${command.take(80)}")
            LocalExecOutcome(
                exitCode = exitCode,
                stdout = stdoutBuf.toString(Charsets.UTF_8.name()),
                stderr = stderrBuf.toString(Charsets.UTF_8.name()),
                timedOut = timedOut,
                truncated = truncated,
                cwd = "/root",
            )
        }
    }

    override fun snapshot(): LocalEngineSnapshot {
        val proc = activeProcess
        val alive = proc?.isAlive == true
        if (proc != null && !alive) {
            lastExitCode = runCatching { proc.exitValue() }.getOrNull()
            activeProcess = null
            startedAtIso = null
        }
        return LocalEngineSnapshot(
            running = alive,
            pid = if (alive) extractPid(proc) else null,
            startedAtIso = if (alive) startedAtIso else null,
            lastExitCode = lastExitCode,
            logs = recentLogs(),
        )
    }

    companion object {
        private const val MAX_LOG_LINES = 80
        private const val MAX_OUTPUT_BYTES = 64 * 1024

        fun buildProotShellArgs(
            prootPath: String,
            rootfsDir: File,
            cwd: String,
            interactive: Boolean,
            command: String?,
        ): List<String> = buildList {
            add(prootPath)
            add("--link2symlink")
            add("-0")
            add("-r")
            add(rootfsDir.absolutePath)
            add("-w")
            add(cwd)
            add("-b")
            add("/dev")
            add("-b")
            add("/proc")
            add("-b")
            add("/sys")
            add("/bin/sh")
            if (!interactive && command != null) {
                add("-c")
                add(command)
            }
        }

        private fun extractPid(proc: Process?): Long? {
            if (proc == null) return null
            return runCatching { proc.javaClass.getMethod("pid").invoke(proc) as? Long }.getOrNull()
        }

        private fun defaultSupportedAbis(): List<String> =
            runCatching { Build.SUPPORTED_ABIS?.toList().orEmpty() }.getOrDefault(emptyList())
    }
}

/**
 * 阶段 2：PRoot 本地运行管理器。
 *
 * 硬性不变量：
 * 1. **远程模式（REMOTE_DESKTOP / REMOTE_SERVER / UNSELECTED）绝不发起任何网络请求或下载！**
 * 2. 检查更新严格校验清单（schema_version、URL、SHA-256、size_bytes、ABI），仅提示用户并标记 `updateAvailable=true`，**绝不自动下载或替换**；
 * 3. 支持 `.part` + `.part.meta` 断点续传（校验 HTTP 206 `Content-Range` 偏移、HTTP 200 重置、HTTP 416 超长清理）、取消保留断点、SHA-256 严格校验；
 * 4. 安装前备份 `.bak` 与 `installed.meta.json`，校验/解包/替换失败自动回退保留既有可用版本（`previousVersionStillRunnable=true`）；
 * 5. 默认 `autoStartOnLaunch=true`，可配置并持久化；
 * 6. 本地引擎启动/停止/命令执行直连 [ProotProcessRunner]，缺失二进制或真机受限时诚实报错，绝不 mock 冒充。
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
    private val supportedAbis: List<String> = runCatching { Build.SUPPORTED_ABIS?.toList().orEmpty() }.getOrDefault(emptyList()),
    private val json: Json = Json { ignoreUnknownKeys = true; encodeDefaults = true },
    private val clock: () -> String = { Instant.now().toString() },
) {
    private val componentsDir = File(storageDir, "components").apply { mkdirs() }
    private var lastManifest: LocalRuntimeManifest? = null
    private var activeDownloadJob: Job? = null

    private val _state = MutableStateFlow(loadInitialState())
    val state: StateFlow<LocalRuntimeState> = _state.asStateFlow()

    private fun loadInitialState(): LocalRuntimeState {
        val autoStart = prefs.getBoolean(KEY_AUTO_START, true)
        val manifestUrl = prefs.getString(KEY_MANIFEST_URL, "")
        val rootfsState = loadComponentState(LocalComponentKind.ROOTFS)
        val coreState = loadComponentState(LocalComponentKind.CORE)
        val probe = processRunner.probe(installedFile(LocalComponentKind.ROOTFS), installedFile(LocalComponentKind.CORE))
        val snap = processRunner.snapshot()
        val initialEngineStatus = computeStoppedEngineStatus(probe)
        return LocalRuntimeState(
            manifestUrl = manifestUrl,
            autoStartOnLaunch = autoStart,
            engineStatus = initialEngineStatus,
            engineMessage = formatEngineStatusMessage(initialEngineStatus, probe),
            enginePid = snap.pid,
            engineStartedAtIso = snap.startedAtIso,
            engineLastExitCode = snap.lastExitCode,
            engineLogs = snap.logs,
            rootfs = rootfsState,
            core = coreState,
            prootBinaryDetected = probe.prootBinaryDetected,
            probeReport = probe,
        )
    }

    private fun loadComponentState(kind: LocalComponentKind): LocalComponentRuntimeState {
        val file = installedFile(kind)
        val meta = readInstalledMeta(kind)
        val prefVersion = prefs.getString(versionKey(kind), "").ifBlank { null }
        val backupVersion = readBackupMeta(kind)?.version
        val skippedVersion = prefs.getString(skippedVersionKey(kind), "").ifBlank { null }
        val installedOk = file.exists() && (meta != null || prefVersion != null)
        val installedVersion = if (installedOk) meta?.version ?: prefVersion else null
        return LocalComponentRuntimeState(
            kind = kind,
            installedVersion = installedVersion,
            installedSha256 = if (installedOk) meta?.sha256 else null,
            installedArch = if (installedOk) meta?.arch else null,
            installedAtIso = if (installedOk) meta?.installedAt else null,
            extracted = if (installedOk) isComponentExtracted(kind) else false,
            backupVersion = backupVersion,
            skippedVersion = skippedVersion,
            hasPartialResumeFile = partFile(kind).exists(),
            previousVersionStillRunnable = installedOk,
        )
    }

    private fun ensureLocalMode(): Result<Unit> {
        return if (runtimeModeProvider() == RuntimeMode.LOCAL_PROOT) {
            Result.success(Unit)
        } else {
            Result.failure(
                IllegalStateException("远程或未选模式下严禁检查/下载/启动 PRoot 本地组件 / PRoot operations blocked outside local mode"),
            )
        }
    }

    fun setManifestUrl(url: String) {
        val clean = url.trim()
        prefs.putString(KEY_MANIFEST_URL, clean)
        _state.update { it.copy(manifestUrl = clean, lastCheckError = null, manifestWarning = null) }
    }

    fun setAutoStartOnLaunch(enabled: Boolean) {
        prefs.putBoolean(KEY_AUTO_START, enabled)
        _state.update { it.copy(autoStartOnLaunch = enabled) }
    }

    fun skipAvailableUpdate(kind: LocalComponentKind) {
        val available = componentState(kind).availableVersion ?: return
        prefs.putString(skippedVersionKey(kind), available)
        updateComponent(kind) {
            it.copy(
                skippedVersion = available,
                updateAvailable = false,
                downloadPhase = if (it.installedVersion != null) LocalDownloadPhase.INSTALLED else LocalDownloadPhase.IDLE,
            )
        }
    }

    fun refreshProbe() {
        val probe = processRunner.probe(installedFile(LocalComponentKind.ROOTFS), installedFile(LocalComponentKind.CORE))
        val snap = processRunner.snapshot()
        _state.update { current ->
            val nextStatus = if (snap.running) LocalEngineStatus.RUNNING else computeStoppedEngineStatus(probe)
            current.copy(
                engineStatus = nextStatus,
                engineMessage = if (snap.running) {
                    "本地 PRoot 引擎运行中 / Running"
                } else {
                    formatEngineStatusMessage(nextStatus, probe)
                },
                enginePid = snap.pid,
                engineStartedAtIso = snap.startedAtIso,
                engineLastExitCode = snap.lastExitCode,
                engineLogs = snap.logs,
                prootBinaryDetected = probe.prootBinaryDetected,
                probeReport = probe,
                rootfs = current.rootfs.copy(extracted = probe.rootfsExtracted),
                core = current.core.copy(extracted = probe.coreExtracted),
            )
        }
    }

    fun onAppStartedIfLocal() {
        if (runtimeModeProvider() != RuntimeMode.LOCAL_PROOT) return
        if (!_state.value.autoStartOnLaunch) return
        startEngine()
    }

    /** 检查更新（仅在 LOCAL_PROOT 模式下执行；严格校验清单；发现更新绝不自动下载）。 */
    suspend fun checkForUpdates(manifestUrlOverride: String? = null): Result<LocalRuntimeManifest> {
        ensureLocalMode().onFailure { return Result.failure(it) }
        val url = (manifestUrlOverride ?: _state.value.manifestUrl).trim()
        if (url.isEmpty() || (!url.startsWith("https://") && !url.startsWith("http://"))) {
            val msg = "请先配置有效的组件清单 URL（http/https）/ Configure a valid manifest URL first"
            _state.update { it.copy(checkingUpdates = false, lastCheckError = msg) }
            return Result.failure(IllegalArgumentException(msg))
        }
        if (manifestUrlOverride != null) {
            prefs.putString(KEY_MANIFEST_URL, url)
        }
        _state.update { it.copy(manifestUrl = url, checkingUpdates = true, lastCheckError = null, manifestWarning = null) }

        return withContext(Dispatchers.IO) {
            runCatching {
                ensureLocalMode().getOrThrow()
                val req = Request.Builder().url(url).get().build()
                httpClient.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) {
                        error("清单请求失败（HTTP ${resp.code}）/ Manifest fetch failed (HTTP ${resp.code})")
                    }
                    val body = resp.body?.string().orEmpty()
                    if (body.length > MAX_MANIFEST_BYTES) {
                        error("清单体积异常过大（>${MAX_MANIFEST_BYTES} B）/ Manifest exceeds safety limit")
                    }
                    val manifest = json.decodeFromString(LocalRuntimeManifest.serializer(), body)
                    val validation = LocalRuntimeManifestValidator.validate(manifest, supportedAbis)
                    if (!validation.valid) {
                        error("清单校验未通过：${validation.errors.joinToString("；")}")
                    }
                    manifest to validation.warnings
                }
            }.onSuccess { (manifest, warnings) ->
                lastManifest = manifest
                val warningText = buildList {
                    if (url.startsWith("http://", ignoreCase = true)) {
                        add("清单地址使用明文 HTTP，建议改用 HTTPS / Manifest uses cleartext HTTP")
                    }
                    addAll(warnings)
                }.joinToString("；").ifBlank { null }
                _state.update { current ->
                    current.copy(
                        checkingUpdates = false,
                        lastCheckError = null,
                        manifestWarning = warningText,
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
            }.map { it.first }
        }
    }

    private fun applyManifest(
        existing: LocalComponentRuntimeState,
        artifact: LocalComponentArtifact?,
    ): LocalComponentRuntimeState {
        if (artifact == null) return existing
        val skipped = existing.skippedVersion == artifact.version
        val hasUpdate = existing.installedVersion != artifact.version && !skipped
        return existing.copy(
            availableVersion = artifact.version,
            availableReleaseNotes = artifact.releaseNotes,
            updateAvailable = hasUpdate,
            totalBytes = if (artifact.sizeBytes > 0L) artifact.sizeBytes else existing.totalBytes,
            downloadPhase = when {
                hasUpdate -> LocalDownloadPhase.UPDATE_AVAILABLE
                existing.installedVersion != null -> LocalDownloadPhase.INSTALLED
                else -> LocalDownloadPhase.IDLE
            },
            lastError = null,
        )
    }

    /** 由用户显式确认后才启动下载、SHA-256 校验、安全解包与原子备份替换。 */
    suspend fun downloadAndInstall(
        kind: LocalComponentKind,
        artifactOverride: LocalComponentArtifact? = null,
    ): Result<Unit> {
        ensureLocalMode().onFailure { return Result.failure(it) }
        val artifact = artifactOverride ?: when (kind) {
            LocalComponentKind.ROOTFS -> lastManifest?.rootfs
            LocalComponentKind.CORE -> lastManifest?.core
        } ?: return Result.failure(
            IllegalStateException("尚未获取到 ${kind.labelZh} 的可用清单信息，请先检查更新 / Fetch manifest first"),
        )

        val validation = LocalRuntimeManifestValidator.validateArtifact(kind, artifact, supportedAbis)
        if (!validation.valid) {
            val msg = "组件清单校验失败：${validation.errors.joinToString("；")}"
            updateComponent(kind) { it.copy(downloadPhase = LocalDownloadPhase.FAILED_RECOVERABLE, lastError = msg) }
            return Result.failure(IllegalArgumentException(msg))
        }

        val currentInstalled = componentState(kind).installedVersion
        val finalFile = installedFile(kind)
        val previousStillRunnable = currentInstalled != null && finalFile.exists()
        val tempPart = partFile(kind)
        val metaFile = partMetaFile(kind)
        val expectedMeta = "${artifact.version}\n${artifact.url}\n${artifact.sha256.lowercase(Locale.ROOT)}"

        activeDownloadJob = currentCoroutineContext()[Job]

        return withContext(Dispatchers.IO) {
            try {
                // 若残留断点文件不属于同一版本/URL/摘要，先清理，避免跨版本拼接字节
                if (tempPart.exists()) {
                    val existingMeta = if (metaFile.exists()) runCatching { metaFile.readText() }.getOrDefault("") else ""
                    if (existingMeta != expectedMeta) {
                        tempPart.delete()
                        metaFile.delete()
                    }
                }
                val existingBytes = if (tempPart.exists()) tempPart.length() else 0L
                runCatching { metaFile.writeText(expectedMeta) }
                ensureLocalMode().getOrThrow()

                val reqBuilder = Request.Builder().url(artifact.url).get()
                if (existingBytes > 0L) {
                    reqBuilder.header("Range", "bytes=$existingBytes-")
                }
                updateComponent(kind) {
                    it.copy(
                        availableVersion = artifact.version,
                        availableReleaseNotes = artifact.releaseNotes,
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

                    var append = false
                    var downloaded = 0L
                    if (resp.code == 206 && existingBytes > 0L) {
                        val rangeStart = LocalRuntimeManifestValidator.parseContentRangeStart(resp.header("Content-Range"))
                        if (rangeStart != null && rangeStart != existingBytes) {
                            tempPart.delete()
                            metaFile.delete()
                            error("断点续传偏移不匹配（期望 $existingBytes，服务端返回 $rangeStart），已重置断点请重试 / Content-Range mismatch")
                        }
                        append = true
                        downloaded = existingBytes
                    } else if (resp.code == 416) {
                        if (artifact.sizeBytes > 0L && existingBytes > artifact.sizeBytes) {
                            tempPart.delete()
                            metaFile.delete()
                            error("本地断点大于清单声明大小（$existingBytes > ${artifact.sizeBytes}），已清理请重新下载 / Oversized partial file")
                        }
                        downloaded = existingBytes
                    }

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
                                    if (runtimeModeProvider() != RuntimeMode.LOCAL_PROOT) {
                                        throw CancellationException("模式已切换为远程，立即中止 PRoot 下载")
                                    }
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

                    // 若为 .tar.gz 归档，先安全解包到暂存目录，失败绝不覆盖现有目录或正式组件
                    var extractedOk = false
                    val stagingExtractDir = File(storageDir, "${kind.id}.extracting")
                    val liveExtractDir = File(storageDir, kind.id)
                    val backupExtractDir = File(storageDir, "${kind.id}.bak")
                    val isGzip = SafeTarGzExtractor.isGzipFile(tempPart)
                    if (isGzip) {
                        updateComponent(kind) { it.copy(downloadPhase = LocalDownloadPhase.EXTRACTING) }
                        val extractRes = SafeTarGzExtractor.extract(tempPart, stagingExtractDir)
                        if (extractRes.isFailure) {
                            stagingExtractDir.deleteRecursively()
                            tempPart.delete()
                            metaFile.delete()
                            val msg = "解包失败：${extractRes.exceptionOrNull()?.message}。" +
                                if (previousStillRunnable) "已保留原版本 $currentInstalled。" else "请核对安装包格式后重试。"
                            updateComponent(kind) {
                                it.copy(
                                    downloadPhase = LocalDownloadPhase.FAILED_RECOVERABLE,
                                    hasPartialResumeFile = false,
                                    lastError = msg,
                                    previousVersionStillRunnable = previousStillRunnable,
                                )
                            }
                            return@withContext Result.failure(extractRes.exceptionOrNull()!!)
                        }
                        extractedOk = true
                    }

                    // 备份旧版归档与元数据，原子替换并在异常时回退
                    val bakFile = backupFile(kind)
                    val metaJsonFile = installedMetaFile(kind)
                    val bakMetaFile = backupMetaFile(kind)
                    val hadBackup = finalFile.exists()
                    if (hadBackup) {
                        finalFile.copyTo(bakFile, overwrite = true)
                        if (metaJsonFile.exists()) metaJsonFile.copyTo(bakMetaFile, overwrite = true)
                    }

                    try {
                        if (finalFile.exists() && !finalFile.delete()) {
                            error("无法替换旧组件文件 / Cannot replace existing artifact")
                        }
                        if (!tempPart.renameTo(finalFile)) {
                            tempPart.copyTo(finalFile, overwrite = true)
                            tempPart.delete()
                        }
                        if (extractedOk) {
                            if (backupExtractDir.exists()) backupExtractDir.deleteRecursively()
                            if (liveExtractDir.exists()) liveExtractDir.renameTo(backupExtractDir)
                            if (!stagingExtractDir.renameTo(liveExtractDir)) {
                                stagingExtractDir.copyRecursively(liveExtractDir, overwrite = true)
                                stagingExtractDir.deleteRecursively()
                            }
                        }
                        val installedMeta = InstalledArtifactMeta(
                            kind = kind.id,
                            version = artifact.version,
                            arch = artifact.arch,
                            sha256 = expectedSha,
                            sizeBytes = finalFile.length(),
                            installedAt = clock(),
                            extracted = isComponentExtracted(kind),
                        )
                        metaJsonFile.writeText(json.encodeToString(InstalledArtifactMeta.serializer(), installedMeta))
                        metaFile.delete()
                        prefs.putString(versionKey(kind), artifact.version)
                        prefs.putString(skippedVersionKey(kind), "")

                        val backupVer = if (hadBackup) currentInstalled else readBackupMeta(kind)?.version
                        updateComponent(kind) {
                            it.copy(
                                installedVersion = artifact.version,
                                installedSha256 = expectedSha,
                                installedArch = artifact.arch,
                                installedAtIso = installedMeta.installedAt,
                                extracted = installedMeta.extracted,
                                backupVersion = backupVer,
                                availableVersion = artifact.version,
                                skippedVersion = null,
                                updateAvailable = false,
                                downloadPhase = LocalDownloadPhase.INSTALLED,
                                downloadedBytes = finalFile.length(),
                                totalBytes = finalFile.length(),
                                hasPartialResumeFile = false,
                                lastError = null,
                                previousVersionStillRunnable = true,
                            )
                        }
                    } catch (swapErr: Throwable) {
                        // 回退至旧版备份文件与目录
                        if (hadBackup && bakFile.exists()) {
                            bakFile.copyTo(finalFile, overwrite = true)
                            if (bakMetaFile.exists()) bakMetaFile.copyTo(metaJsonFile, overwrite = true)
                        }
                        if (extractedOk && backupExtractDir.exists()) {
                            if (liveExtractDir.exists()) liveExtractDir.deleteRecursively()
                            backupExtractDir.renameTo(liveExtractDir)
                        }
                        stagingExtractDir.deleteRecursively()
                        throw swapErr
                    }

                    refreshProbe()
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
                    append("下载/安装失败：${err.message ?: err.javaClass.simpleName}。")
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
        ensureLocalMode().onFailure { return Result.failure(it) }
        val rootfs = installedFile(LocalComponentKind.ROOTFS)
        val core = installedFile(LocalComponentKind.CORE)
        val probe = processRunner.probe(rootfs, core)
        if (!rootfs.exists() || !core.exists()) {
            val msg = "尚未完成系统包与核心安装，无法启动本地引擎 / Rootfs or core not installed"
            _state.update {
                it.copy(
                    engineStatus = LocalEngineStatus.NOT_INSTALLED,
                    engineMessage = msg,
                    probeReport = probe,
                    prootBinaryDetected = probe.prootBinaryDetected,
                )
            }
            return Result.failure(IllegalStateException(msg))
        }
        _state.update { it.copy(engineStatus = LocalEngineStatus.STARTING, engineMessage = "正在尝试启动本地引擎… / Starting…") }
        val res = processRunner.startEngine(rootfs, core)
        val snap = processRunner.snapshot()
        val afterProbe = processRunner.probe(rootfs, core)
        res.onSuccess {
            _state.update {
                it.copy(
                    engineStatus = LocalEngineStatus.RUNNING,
                    engineMessage = "本地 PRoot 引擎运行中 / Running (pid=${snap.pid ?: "unknown"})",
                    enginePid = snap.pid,
                    engineStartedAtIso = snap.startedAtIso,
                    engineLastExitCode = snap.lastExitCode,
                    engineLogs = snap.logs,
                    prootBinaryDetected = afterProbe.prootBinaryDetected,
                    probeReport = afterProbe,
                )
            }
        }.onFailure { err ->
            val status = if (afterProbe.readyToLaunch) {
                LocalEngineStatus.FAILED
            } else {
                LocalEngineStatus.ENGINE_UNAVAILABLE
            }
            _state.update {
                it.copy(
                    engineStatus = status,
                    engineMessage = err.message ?: "启动本地引擎失败 / Engine start failed",
                    enginePid = null,
                    engineStartedAtIso = null,
                    engineLastExitCode = snap.lastExitCode,
                    engineLogs = snap.logs,
                    prootBinaryDetected = afterProbe.prootBinaryDetected,
                    probeReport = afterProbe,
                )
            }
        }
        return res
    }

    fun stopEngine() {
        _state.update { it.copy(engineStatus = LocalEngineStatus.STOPPING, engineMessage = "正在停止本地引擎… / Stopping…") }
        processRunner.stopEngine()
        refreshProbe()
    }

    suspend fun execCommandAsync(
        command: String,
        timeoutMs: Long = ProotProcessRunner.DEFAULT_EXEC_TIMEOUT_MS,
    ): Result<LocalExecOutcome> = withContext(Dispatchers.IO) {
        execCommand(command, timeoutMs)
    }

    fun execCommand(
        command: String,
        timeoutMs: Long = ProotProcessRunner.DEFAULT_EXEC_TIMEOUT_MS,
    ): Result<LocalExecOutcome> {
        val snap = processRunner.snapshot()
        if (_state.value.engineStatus != LocalEngineStatus.RUNNING || !snap.running) {
            refreshProbe()
            return Result.failure(
                IllegalStateException(
                    _state.value.engineMessage ?: "本地 PRoot 引擎未运行，无法执行命令 / Local engine not running",
                ),
            )
        }
        val res = processRunner.execCommand(command, timeoutMs)
        val after = processRunner.snapshot()
        _state.update {
            it.copy(
                engineLogs = after.logs,
                engineLastExitCode = res.getOrNull()?.exitCode ?: after.lastExitCode,
            )
        }
        return res
    }

    private fun computeStoppedEngineStatus(probe: LocalProotProbeReport): LocalEngineStatus = when {
        !probe.rootfsArchiveInstalled || !probe.coreArchiveInstalled -> LocalEngineStatus.NOT_INSTALLED
        !probe.readyToLaunch -> LocalEngineStatus.ENGINE_UNAVAILABLE
        else -> LocalEngineStatus.STOPPED
    }

    private fun formatEngineStatusMessage(status: LocalEngineStatus, probe: LocalProotProbeReport): String = when (status) {
        LocalEngineStatus.NOT_INSTALLED -> "尚未安装系统包与核心（远程模式可永久不安装） / Not installed"
        LocalEngineStatus.ENGINE_UNAVAILABLE -> "${probe.blockingReasonZh ?: "缺少 proot 或未解包"} / ${probe.blockingReasonEn ?: "Unavailable"}"
        LocalEngineStatus.STOPPED -> "环境就绪，本地引擎已停止 / Engine ready (stopped)"
        LocalEngineStatus.STARTING -> "正在启动 / Starting"
        LocalEngineStatus.RUNNING -> "运行中 / Running"
        LocalEngineStatus.STOPPING -> "正在停止 / Stopping"
        LocalEngineStatus.FAILED -> "启动失败 / Engine failed"
    }

    private fun isComponentExtracted(kind: LocalComponentKind): Boolean = when (kind) {
        LocalComponentKind.ROOTFS -> {
            val dir = File(storageDir, "rootfs")
            File(dir, "bin/sh").exists() || File(dir, "usr/bin/sh").exists()
        }
        LocalComponentKind.CORE -> {
            val dir = File(storageDir, "core")
            dir.exists() && dir.isDirectory && (dir.listFiles()?.isNotEmpty() == true)
        }
    }

    private fun readInstalledMeta(kind: LocalComponentKind): InstalledArtifactMeta? {
        val file = installedMetaFile(kind)
        if (!file.exists()) return null
        return runCatching { json.decodeFromString(InstalledArtifactMeta.serializer(), file.readText()) }.getOrNull()
    }

    private fun readBackupMeta(kind: LocalComponentKind): InstalledArtifactMeta? {
        val file = backupMetaFile(kind)
        if (!file.exists()) return null
        return runCatching { json.decodeFromString(InstalledArtifactMeta.serializer(), file.readText()) }.getOrNull()
    }

    private fun installedFile(kind: LocalComponentKind): File = File(componentsDir, "${kind.id}.bin")
    private fun backupFile(kind: LocalComponentKind): File = File(componentsDir, "${kind.id}.bak")
    private fun installedMetaFile(kind: LocalComponentKind): File = File(componentsDir, "${kind.id}.meta.json")
    private fun backupMetaFile(kind: LocalComponentKind): File = File(componentsDir, "${kind.id}.bak.meta.json")
    private fun partFile(kind: LocalComponentKind): File = File(componentsDir, "${kind.id}.part")
    private fun partMetaFile(kind: LocalComponentKind): File = File(componentsDir, "${kind.id}.part.meta")
    private fun versionKey(kind: LocalComponentKind): String = "version_${kind.id}"
    private fun skippedVersionKey(kind: LocalComponentKind): String = "skipped_version_${kind.id}"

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
        private const val MAX_MANIFEST_BYTES = 512 * 1024

        fun create(context: Context, runtimeModeProvider: () -> RuntimeMode): LocalProotRuntimeManager {
            val appCtx = context.applicationContext
            val runtimeDir = File(appCtx.filesDir, "proot-runtime").apply { mkdirs() }
            val nativeLibDir = appCtx.applicationInfo.nativeLibraryDir?.let { File(it) }
            val abis = runCatching { Build.SUPPORTED_ABIS?.toList().orEmpty() }.getOrDefault(emptyList())
            return LocalProotRuntimeManager(
                storageDir = runtimeDir,
                prefs = SharedPrefsLocalRuntimePrefs(appCtx),
                runtimeModeProvider = runtimeModeProvider,
                processRunner = AndroidProotProcessRunner(runtimeDir, nativeLibDir, abis, Build.VERSION.SDK_INT),
                supportedAbis = abis,
            )
        }
    }
}
