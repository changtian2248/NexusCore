package ai.nexuscore.mobile

import ai.nexuscore.mobile.core.models.LocalComponentArtifact
import ai.nexuscore.mobile.core.models.LocalComponentKind
import ai.nexuscore.mobile.core.models.LocalDownloadPhase
import ai.nexuscore.mobile.core.models.LocalEngineStatus
import ai.nexuscore.mobile.core.models.LocalRuntimeManifest
import ai.nexuscore.mobile.core.models.RuntimeMode
import ai.nexuscore.mobile.core.runtime.InMemoryLocalRuntimePrefs
import ai.nexuscore.mobile.core.runtime.LocalExecOutcome
import ai.nexuscore.mobile.core.runtime.LocalProotEnvironmentProbe
import ai.nexuscore.mobile.core.runtime.LocalProotRuntimeManager
import ai.nexuscore.mobile.core.runtime.LocalRuntimeManifestValidator
import ai.nexuscore.mobile.core.runtime.ProotProcessRunner
import ai.nexuscore.mobile.core.runtime.SafeTarGzExtractor
import kotlinx.coroutines.test.runTest
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicInteger
import java.util.zip.GZIPOutputStream

class LocalProotRuntimeManagerTest {
    private lateinit var tempDir: File
    private lateinit var mockHttpClient: OkHttpClient
    private val hitCount = AtomicInteger(0)
    private val baseUrl = "https://local-runtime.test"

    private val v1Bytes = "nexuscore-rootfs-v1-payload-0123456789".toByteArray(StandardCharsets.UTF_8)
    private val v2Bytes = "nexuscore-rootfs-v2-payload-abcdefghij".toByteArray(StandardCharsets.UTF_8)

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private val missingProotRunner = object : ProotProcessRunner {
        override fun isProotBinaryAvailable(): Boolean = false
        override fun startEngine(rootfsFile: File, coreFile: File): Result<Unit> =
            Result.failure(IllegalStateException("proot binary missing"))
        override fun stopEngine() = Unit
        override fun execCommand(command: String, timeoutMs: Long): Result<LocalExecOutcome> =
            Result.failure(IllegalStateException("not running"))
    }

    @Before
    fun setUp() {
        tempDir = Files.createTempDirectory("nc-proot-test").toFile()
        hitCount.set(0)

        // 使用进程内 OkHttp Interceptor 模拟远端清单与 Range 断点续传，
        // 避免在无网络/受限 TCP 的 CI 或沙箱环境依赖回环端口。
        mockHttpClient = OkHttpClient.Builder()
            .addInterceptor { chain ->
                val req = chain.request()
                hitCount.incrementAndGet()
                val builder = Response.Builder()
                    .request(req)
                    .protocol(Protocol.HTTP_1_1)
                when (req.url.encodedPath) {
                    "/manifest.json" -> {
                        val json = """
                            {
                              "rootfs": {
                                "version": "1.0.0",
                                "url": "$baseUrl/rootfs-v1.bin",
                                "sha256": "${sha256Hex(v1Bytes)}",
                                "size_bytes": ${v1Bytes.size}
                              },
                              "core": {
                                "version": "1.0.0",
                                "url": "$baseUrl/rootfs-v1.bin",
                                "sha256": "${sha256Hex(v1Bytes)}",
                                "size_bytes": ${v1Bytes.size}
                              }
                            }
                        """.trimIndent()
                        builder
                            .code(200)
                            .message("OK")
                            .body(json.toResponseBody("application/json".toMediaType()))
                            .build()
                    }

                    "/rootfs-v1.bin" -> {
                        val range = req.header("Range")
                        if (range != null && range.startsWith("bytes=")) {
                            val start = range.removePrefix("bytes=").substringBefore("-").toIntOrNull() ?: 0
                            val slice = if (start in 0..v1Bytes.size) {
                                v1Bytes.copyOfRange(start, v1Bytes.size)
                            } else {
                                ByteArray(0)
                            }
                            builder
                                .code(206)
                                .message("Partial Content")
                                .header("Content-Range", "bytes $start-${v1Bytes.lastIndex}/${v1Bytes.size}")
                                .body(slice.toResponseBody("application/octet-stream".toMediaType()))
                                .build()
                        } else {
                            builder
                                .code(200)
                                .message("OK")
                                .body(v1Bytes.toResponseBody("application/octet-stream".toMediaType()))
                                .build()
                        }
                    }

                    "/rootfs-v2-corrupt.bin" -> {
                        val corrupt = "corrupted-bytes".toByteArray(StandardCharsets.UTF_8)
                        builder
                            .code(200)
                            .message("OK")
                            .body(corrupt.toResponseBody("application/octet-stream".toMediaType()))
                            .build()
                    }

                    "/rootfs-bad-range.bin" -> {
                        builder
                            .code(206)
                            .message("Partial Content")
                            .header("Content-Range", "bytes 0-${v1Bytes.lastIndex}/${v1Bytes.size}")
                            .body(v1Bytes.toResponseBody("application/octet-stream".toMediaType()))
                            .build()
                    }

                    "/rootfs-416.bin" -> {
                        builder
                            .code(416)
                            .message("Range Not Satisfiable")
                            .body(ByteArray(0).toResponseBody("application/octet-stream".toMediaType()))
                            .build()
                    }

                    else -> builder
                        .code(404)
                        .message("Not Found")
                        .body(ByteArray(0).toResponseBody("application/octet-stream".toMediaType()))
                        .build()
                }
            }
            .build()
    }

    @After
    fun tearDown() {
        tempDir.deleteRecursively()
    }

    @Test
    fun remoteModeNeverChecksOrDownloadsComponents() = runTest {
        var mode = RuntimeMode.REMOTE_DESKTOP
        val manager = LocalProotRuntimeManager(
            storageDir = tempDir,
            prefs = InMemoryLocalRuntimePrefs(),
            runtimeModeProvider = { mode },
            processRunner = missingProotRunner,
            httpClient = mockHttpClient,
        )

        assertTrue(manager.checkForUpdates("$baseUrl/manifest.json").isFailure)
        assertTrue(
            manager.downloadAndInstall(
                LocalComponentKind.ROOTFS,
                LocalComponentArtifact("1.0.0", url = "$baseUrl/rootfs-v1.bin", sha256 = sha256Hex(v1Bytes)),
            ).isFailure,
        )

        mode = RuntimeMode.REMOTE_SERVER
        assertTrue(manager.checkForUpdates("$baseUrl/manifest.json").isFailure)
        assertEquals(0, hitCount.get())
    }

    @Test
    fun checkShowsUpdateWithoutAutoDownloadAndSupportsRangeResumeAndRollbackProtection() = runTest {
        val prefs = InMemoryLocalRuntimePrefs()
        val manager = LocalProotRuntimeManager(
            storageDir = tempDir,
            prefs = prefs,
            runtimeModeProvider = { RuntimeMode.LOCAL_PROOT },
            processRunner = missingProotRunner,
            httpClient = mockHttpClient,
        )

        // 默认随应用启动可配置
        assertTrue(manager.state.value.autoStartOnLaunch)
        manager.setAutoStartOnLaunch(false)
        assertFalse(manager.state.value.autoStartOnLaunch)

        // 检查更新只提示不自动下载
        val manifestRes = manager.checkForUpdates("$baseUrl/manifest.json")
        assertTrue(manifestRes.isSuccess)
        assertTrue(manager.state.value.rootfs.updateAvailable)
        assertNull(manager.state.value.rootfs.installedVersion)
        assertEquals(1, hitCount.get())

        // 模拟断点文件 .part + 匹配 .part.meta 并验证 Range 206 续传 + SHA-256 校验通过
        val partFile = File(tempDir, "components/rootfs.part")
        val partMetaFile = File(tempDir, "components/rootfs.part.meta")
        partFile.parentFile?.mkdirs()
        partFile.writeBytes(v1Bytes.copyOfRange(0, 10))
        partMetaFile.writeText("1.0.0\n$baseUrl/rootfs-v1.bin\n${sha256Hex(v1Bytes)}")
        val installRootfs = manager.downloadAndInstall(LocalComponentKind.ROOTFS)
        assertTrue(installRootfs.isSuccess)
        assertEquals("1.0.0", manager.state.value.rootfs.installedVersion)
        assertEquals(LocalDownloadPhase.INSTALLED, manager.state.value.rootfs.downloadPhase)
        assertEquals(v1Bytes.size.toLong(), File(tempDir, "components/rootfs.bin").length())
        assertTrue(File(tempDir, "components/rootfs.meta.json").exists())

        // 跳过更新必须记住用户选择
        manager.checkForUpdates("$baseUrl/manifest.json")
        manager.skipAvailableUpdate(LocalComponentKind.CORE)
        assertEquals("1.0.0", manager.state.value.core.skippedVersion)
        assertFalse(manager.state.value.core.updateAvailable)

        // 更新时校验失败必须保留旧版 1.0.0 并清理损坏 .part
        val badUpdate = manager.downloadAndInstall(
            LocalComponentKind.ROOTFS,
            LocalComponentArtifact(
                version = "2.0.0",
                url = "$baseUrl/rootfs-v2-corrupt.bin",
                sha256 = sha256Hex(v2Bytes),
                sizeBytes = v2Bytes.size.toLong(),
            ),
        )
        assertTrue(badUpdate.isFailure)
        assertEquals("1.0.0", manager.state.value.rootfs.installedVersion)
        assertTrue(manager.state.value.rootfs.previousVersionStillRunnable)
        assertEquals(LocalDownloadPhase.FAILED_RECOVERABLE, manager.state.value.rootfs.downloadPhase)
        assertFalse(partFile.exists())

        // Content-Range 起始偏移不匹配时必须报错并重置断点，绝不损坏拼接
        partFile.writeBytes(v1Bytes.copyOfRange(0, 10))
        partMetaFile.writeText("1.1.0\n$baseUrl/rootfs-bad-range.bin\n${sha256Hex(v1Bytes)}")
        val badRange = manager.downloadAndInstall(
            LocalComponentKind.ROOTFS,
            LocalComponentArtifact(
                version = "1.1.0",
                url = "$baseUrl/rootfs-bad-range.bin",
                sha256 = sha256Hex(v1Bytes),
                sizeBytes = v1Bytes.size.toLong(),
            ),
        )
        assertTrue(badRange.isFailure)
        assertFalse(partFile.exists())
        assertEquals("1.0.0", manager.state.value.rootfs.installedVersion)

        // HTTP 416 且本地断点大于声明大小时必须清理断点并诚实失败
        partFile.writeBytes(ByteArray(v1Bytes.size + 20))
        partMetaFile.writeText("1.2.0\n$baseUrl/rootfs-416.bin\n${sha256Hex(v1Bytes)}")
        val oversized416 = manager.downloadAndInstall(
            LocalComponentKind.ROOTFS,
            LocalComponentArtifact(
                version = "1.2.0",
                url = "$baseUrl/rootfs-416.bin",
                sha256 = sha256Hex(v1Bytes),
                sizeBytes = v1Bytes.size.toLong(),
            ),
        )
        assertTrue(oversized416.isFailure)
        assertFalse(partFile.exists())

        // 安装 core 后缺失 proot 二进制必须诚实进入 ENGINE_UNAVAILABLE
        assertTrue(manager.downloadAndInstall(LocalComponentKind.CORE).isSuccess)
        assertEquals(LocalEngineStatus.ENGINE_UNAVAILABLE, manager.state.value.engineStatus)
        assertTrue(manager.startEngine().isFailure)
        assertEquals(LocalEngineStatus.ENGINE_UNAVAILABLE, manager.state.value.engineStatus)

        // 升级 core 到 1.1.0 后必须保留 backupVersion=1.0.0
        assertTrue(
            manager.downloadAndInstall(
                LocalComponentKind.CORE,
                LocalComponentArtifact(
                    version = "1.1.0",
                    url = "$baseUrl/rootfs-v1.bin",
                    sha256 = sha256Hex(v1Bytes),
                    sizeBytes = v1Bytes.size.toLong(),
                ),
            ).isSuccess,
        )
        assertEquals("1.1.0", manager.state.value.core.installedVersion)
        assertEquals("1.0.0", manager.state.value.core.backupVersion)

        // 若残留不同版本的 .part + .part.meta，必须清掉旧断点重新拉取，绝不跨版本拼接
        val corePart = File(tempDir, "components/core.part")
        val coreMeta = File(tempDir, "components/core.part.meta")
        corePart.writeBytes("stale-v0-bytes".toByteArray(StandardCharsets.UTF_8))
        coreMeta.writeText("0.9.0\n$baseUrl/old-core.bin")
        assertTrue(manager.downloadAndInstall(LocalComponentKind.CORE).isSuccess)
        assertEquals(v1Bytes.size.toLong(), File(tempDir, "components/core.bin").length())
        assertFalse(corePart.exists())
        assertFalse(coreMeta.exists())
    }

    @Test
    fun validatesManifestSchemaUrlSha256AndAbiCompatibility() {
        val validSha = sha256Hex(v1Bytes)
        val badSchema = LocalRuntimeManifestValidator.validate(
            LocalRuntimeManifest(
                schemaVersion = 99,
                rootfs = LocalComponentArtifact("1.0.0", "arm64-v8a", "https://example.com/r.tar.gz", validSha),
            ),
            supportedAbis = listOf("arm64-v8a"),
        )
        assertFalse(badSchema.valid)

        val badScheme = LocalRuntimeManifestValidator.validate(
            LocalRuntimeManifest(
                rootfs = LocalComponentArtifact("1.0.0", "arm64-v8a", "file:///etc/passwd", validSha),
            ),
            supportedAbis = listOf("arm64-v8a"),
        )
        assertFalse(badScheme.valid)

        val badAbi = LocalRuntimeManifestValidator.validate(
            LocalRuntimeManifest(
                rootfs = LocalComponentArtifact("1.0.0", "x86_64", "https://example.com/r.tar.gz", validSha),
            ),
            supportedAbis = listOf("arm64-v8a"),
        )
        assertFalse(badAbi.valid)

        val httpWarn = LocalRuntimeManifestValidator.validate(
            LocalRuntimeManifest(
                rootfs = LocalComponentArtifact("1.0.0", "arm64-v8a", "http://192.168.1.5/r.tar.gz", validSha, 128),
            ),
            supportedAbis = listOf("arm64-v8a"),
        )
        assertTrue(httpWarn.valid)
        assertTrue(httpWarn.warnings.isNotEmpty())
        assertEquals(10L, LocalRuntimeManifestValidator.parseContentRangeStart("bytes 10-99/100"))
        assertNull(LocalRuntimeManifestValidator.parseContentRangeStart("invalid"))
    }

    @Test
    fun safelyExtractsTarGzAndRejectsPathTraversalAndProbeReportsWxHonesty() {
        val goodArchive = File(tempDir, "good.tar.gz")
        goodArchive.writeBytes(buildTarGz(listOf("bin/sh" to ("#!/bin/sh\necho ok\n" to '0'))))
        val outDir = File(tempDir, "rootfs")
        val extracted = SafeTarGzExtractor.extract(goodArchive, outDir)
        assertTrue(extracted.isSuccess)
        assertTrue(File(outDir, "bin/sh").exists())

        val evilArchive = File(tempDir, "evil.tar.gz")
        evilArchive.writeBytes(buildTarGz(listOf("../escape.txt" to ("bad" to '0'))))
        assertTrue(SafeTarGzExtractor.extract(evilArchive, File(tempDir, "bad-out")).isFailure)

        val coreBin = File(tempDir, "components/core.bin").apply { parentFile?.mkdirs(); writeText("ok") }
        val rootfsBin = File(tempDir, "components/rootfs.bin").apply { writeText("ok") }
        val probeMissing = LocalProotEnvironmentProbe.probe(
            storageDir = tempDir,
            nativeLibDir = File(tempDir, "native"),
            rootfsArchive = rootfsBin,
            coreArchive = coreBin,
            supportedAbis = listOf("arm64-v8a"),
            sdkInt = 35,
        )
        assertFalse(probeMissing.readyToLaunch)
        assertFalse(probeMissing.prootBinaryDetected)
        assertTrue(probeMissing.rootfsExtracted)
        assertTrue(probeMissing.wxExecRestrictionNoteZh.contains("W^X"))
    }

    private fun buildTarGz(entries: List<Pair<String, Pair<String, Char>>>): ByteArray {
        val tarOut = ByteArrayOutputStream()
        for ((name, pair) in entries) {
            val (content, typeFlag) = pair
            val data = content.toByteArray(StandardCharsets.UTF_8)
            val header = ByteArray(512)
            val nameBytes = name.toByteArray(StandardCharsets.UTF_8)
            System.arraycopy(nameBytes, 0, header, 0, nameBytes.size)
            "0000755\u0000".toByteArray(StandardCharsets.US_ASCII).copyInto(header, 100)
            "0000000\u0000".toByteArray(StandardCharsets.US_ASCII).copyInto(header, 108)
            "0000000\u0000".toByteArray(StandardCharsets.US_ASCII).copyInto(header, 116)
            data.size.toString(8).padStart(11, '0').toByteArray(StandardCharsets.US_ASCII).copyInto(header, 124)
            "00000000000\u0000".toByteArray(StandardCharsets.US_ASCII).copyInto(header, 136)
            "        ".toByteArray(StandardCharsets.US_ASCII).copyInto(header, 148)
            header[156] = typeFlag.code.toByte()
            "ustar\u000000".toByteArray(StandardCharsets.US_ASCII).copyInto(header, 257)
            val checksum = header.sumOf { it.toInt() and 0xFF }
            checksum.toString(8).padStart(6, '0').toByteArray(StandardCharsets.US_ASCII).copyInto(header, 148)
            header[154] = 0
            header[155] = ' '.code.toByte()
            tarOut.write(header)
            tarOut.write(data)
            val rem = data.size % 512
            if (rem != 0) tarOut.write(ByteArray(512 - rem))
        }
        tarOut.write(ByteArray(1024))
        val gzOut = ByteArrayOutputStream()
        GZIPOutputStream(gzOut).use { it.write(tarOut.toByteArray()) }
        return gzOut.toByteArray()
    }
}
