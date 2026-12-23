package ai.nexuscore.mobile.core.runtime

import ai.nexuscore.mobile.core.models.LocalComponentArtifact
import ai.nexuscore.mobile.core.models.LocalComponentKind
import ai.nexuscore.mobile.core.models.LocalProotProbeReport
import ai.nexuscore.mobile.core.models.LocalRuntimeManifest
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.util.Locale
import java.util.zip.GZIPInputStream

data class ManifestValidationResult(
    val valid: Boolean,
    val errors: List<String>,
    val warnings: List<String>,
)

/**
 * 本地 PRoot 组件清单校验器。
 * - 校验 schema_version、URL 协议（禁止 file:// 等非 http(s)）、SHA-256 格式、文件大小非负与 ABI 兼容性；
 * - 对明文 http:// 镜像给出安全警告（允许局域网自建，但如实提醒）。
 */
object LocalRuntimeManifestValidator {
    private val SHA256_REGEX = Regex("^[0-9a-fA-F]{64}$")
    private val SUPPORTED_SCHEMA_VERSIONS = setOf(1)
    private val UNIVERSAL_ARCHES = setOf("any", "noarch", "universal")

    fun validate(
        manifest: LocalRuntimeManifest,
        supportedAbis: List<String> = emptyList(),
    ): ManifestValidationResult {
        val errors = mutableListOf<String>()
        val warnings = mutableListOf<String>()

        if (manifest.schemaVersion !in SUPPORTED_SCHEMA_VERSIONS) {
            errors += "不支持的清单 schema_version=${manifest.schemaVersion}（当前仅支持 v1）/ Unsupported manifest schema_version"
        }
        if (manifest.rootfs == null && manifest.core == null) {
            errors += "清单未包含任何可用组件（rootfs / core 均为空）/ Manifest contains no artifacts"
        }

        manifest.rootfs?.let {
            val res = validateArtifact(LocalComponentKind.ROOTFS, it, supportedAbis)
            errors += res.errors
            warnings += res.warnings
        }
        manifest.core?.let {
            val res = validateArtifact(LocalComponentKind.CORE, it, supportedAbis)
            errors += res.errors
            warnings += res.warnings
        }

        return ManifestValidationResult(valid = errors.isEmpty(), errors = errors, warnings = warnings)
    }

    fun validateArtifact(
        kind: LocalComponentKind,
        artifact: LocalComponentArtifact,
        supportedAbis: List<String> = emptyList(),
    ): ManifestValidationResult {
        val errors = mutableListOf<String>()
        val warnings = mutableListOf<String>()
        val tag = "${kind.labelZh}(${kind.id})"

        if (artifact.version.isBlank() || artifact.version.length > 64 || artifact.version.any { it.isWhitespace() || it == '/' || it == '\\' }) {
            errors += "$tag 版本号非法：${artifact.version} / Invalid artifact version"
        }
        val cleanUrl = artifact.url.trim()
        if (cleanUrl.isEmpty() || cleanUrl.any { it.isWhitespace() || it.code < 0x20 }) {
            errors += "$tag 下载地址非法 / Invalid artifact URL"
        } else if (cleanUrl.startsWith("http://", ignoreCase = true)) {
            warnings += "$tag 使用明文 HTTP 地址；建议改用 HTTPS（仍会执行严格 SHA-256 校验） / Using cleartext HTTP; HTTPS recommended"
        } else if (!cleanUrl.startsWith("https://", ignoreCase = true)) {
            errors += "$tag 下载地址必须为 http:// 或 https:// / URL must use http or https"
        }
        if (!SHA256_REGEX.matches(artifact.sha256.trim())) {
            errors += "$tag 缺少合法 64 位 SHA-256 校验值 / Invalid 64-hex SHA-256"
        }
        if (artifact.sizeBytes < 0L) {
            errors += "$tag size_bytes 不能为负数 / size_bytes must be non-negative"
        }
        val artifactArch = artifact.arch.trim().lowercase(Locale.ROOT)
        if (supportedAbis.isNotEmpty() && artifactArch.isNotEmpty() && artifactArch !in UNIVERSAL_ARCHES) {
            val normalizedHostAbis = supportedAbis.map { it.trim().lowercase(Locale.ROOT) }
            if (artifactArch !in normalizedHostAbis) {
                errors += "$tag 架构 $artifactArch 与设备支持的 ABI ${supportedAbis.joinToString("/")} 不匹配 / Incompatible ABI"
            }
        }
        return ManifestValidationResult(valid = errors.isEmpty(), errors = errors, warnings = warnings)
    }

    /** 解析 HTTP Content-Range（例如 `bytes 10-99/100`）的起始偏移字节，非法返回 null。 */
    fun parseContentRangeStart(headerValue: String?): Long? {
        if (headerValue.isNullOrBlank()) return null
        val match = Regex("^bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)$", RegexOption.IGNORE_CASE)
            .matchEntire(headerValue.trim())
            ?: return null
        return match.groupValues[1].toLongOrNull()
    }
}

/**
 * 纯 JDK 安全 `.tar.gz` 解包器（零额外 Gradle 依赖）。
 * - 拒绝绝对路径、`..` 路径遍历、空字节、逃逸软链/硬链及超大解包炸弹。
 */
object SafeTarGzExtractor {
    private const val DEFAULT_MAX_TOTAL_BYTES = 2L * 1024L * 1024L * 1024L // 2 GiB
    private const val DEFAULT_MAX_ENTRIES = 100_000

    fun isGzipFile(file: File): Boolean {
        if (!file.exists() || !file.isFile || file.length() < 2L) return false
        return runCatching {
            FileInputStream(file).use { input ->
                val b0 = input.read()
                val b1 = input.read()
                b0 == 0x1F && b1 == 0x8B
            }
        }.getOrDefault(false)
    }

    fun extract(
        archiveFile: File,
        targetDir: File,
        maxTotalBytes: Long = DEFAULT_MAX_TOTAL_BYTES,
        maxEntries: Int = DEFAULT_MAX_ENTRIES,
    ): Result<Int> = runCatching {
        require(isGzipFile(archiveFile)) { "文件不是合法 gzip 压缩包 / Not a gzip archive" }
        if (targetDir.exists()) {
            targetDir.deleteRecursively()
        }
        check(targetDir.mkdirs()) { "无法创建解包目录：${targetDir.absolutePath}" }
        val rootCanonical = targetDir.canonicalFile

        var extractedEntries = 0
        var totalWritten = 0L
        var pendingLongName: String? = null
        var pendingLongLink: String? = null

        GZIPInputStream(BufferedInputStream(FileInputStream(archiveFile))).use { gz ->
            val header = ByteArray(512)
            while (true) {
                val readHeader = readFully(gz, header)
                if (readHeader == 0) break
                if (readHeader < 512) error("tar 头部意外截断 / Truncated tar header")
                if (header.all { it.toInt() == 0 }) break

                val rawName = parseCString(header, 0, 100)
                val prefix = parseCString(header, 345, 155)
                val baseName = if (prefix.isNotEmpty()) "$prefix/$rawName" else rawName
                val entryName = pendingLongName ?: baseName
                pendingLongName = null

                val mode = parseOctal(header, 100, 8)
                val size = parseOctal(header, 124, 12)
                require(size >= 0L) { "tar 条目大小非法 / Negative tar entry size" }
                val typeFlag = header[156].toInt().toChar()
                val rawLinkName = parseCString(header, 157, 100)
                val linkName = pendingLongLink ?: rawLinkName
                pendingLongLink = null

                when (typeFlag) {
                    'L' -> {
                        val nameBytes = readExactBytes(gz, size.toInt())
                        pendingLongName = String(nameBytes, StandardCharsets.UTF_8).trimEnd('\u0000')
                        skipPadding(gz, size)
                        continue
                    }
                    'K' -> {
                        val linkBytes = readExactBytes(gz, size.toInt())
                        pendingLongLink = String(linkBytes, StandardCharsets.UTF_8).trimEnd('\u0000')
                        skipPadding(gz, size)
                        continue
                    }
                }

                extractedEntries++
                require(extractedEntries <= maxEntries) { "解包条目数超过安全上限 ($maxEntries)" }

                val normalizedRel = sanitizeEntryPath(entryName)
                if (normalizedRel.isEmpty()) {
                    skipFully(gz, size)
                    skipPadding(gz, size)
                    continue
                }
                val destFile = File(rootCanonical, normalizedRel)
                val destCanonical = destFile.canonicalFile
                assertInsideRoot(rootCanonical, destCanonical, entryName)

                when (typeFlag) {
                    '5' -> {
                        destFile.mkdirs()
                        skipFully(gz, size)
                    }
                    '2' -> {
                        destFile.parentFile?.mkdirs()
                        val targetPath = Paths.get(linkName)
                        if (targetPath.isAbsolute) {
                            error("拒绝绝对路径软链：$entryName -> $linkName")
                        }
                        val parentDir = destCanonical.parentFile ?: error("无法解析软链父目录：$entryName")
                        val resolvedTarget = parentDir.toPath().resolve(targetPath).normalize()
                        val rootPath = rootCanonical.toPath().normalize()
                        if (!resolvedTarget.startsWith(rootPath)) {
                            error("拒绝越界软链：$entryName -> $linkName")
                        }
                        if (destFile.exists()) destFile.delete()
                        Files.createSymbolicLink(destFile.toPath(), targetPath)
                        skipFully(gz, size)
                    }
                    '1' -> {
                        val targetRel = sanitizeEntryPath(linkName)
                        val linkTarget = File(rootCanonical, targetRel).canonicalFile
                        assertInsideRoot(rootCanonical, linkTarget, linkName)
                        error("出于安全考虑暂不支持 tar 硬链条目：$entryName -> $linkName")
                    }
                    '0', '\u0000' -> {
                        destFile.parentFile?.mkdirs()
                        FileOutputStream(destFile).use { out ->
                            val buf = ByteArray(16 * 1024)
                            var remaining = size
                            while (remaining > 0L) {
                                val toRead = minOf(remaining, buf.size.toLong()).toInt()
                                val n = gz.read(buf, 0, toRead)
                                if (n == -1) error("tar 条目内容意外截断：$entryName")
                                totalWritten += n
                                require(totalWritten <= maxTotalBytes) { "解包总大小超出安全上限 ($maxTotalBytes B)" }
                                out.write(buf, 0, n)
                                remaining -= n
                            }
                        }
                        if ((mode and 0b001_000_000L) != 0L) {
                            destFile.setExecutable(true, false)
                        }
                    }
                    else -> {
                        skipFully(gz, size)
                    }
                }
                skipPadding(gz, size)
            }
        }
        extractedEntries
    }

    private fun sanitizeEntryPath(raw: String): String {
        val cleaned = raw.replace('\\', '/')
        if (cleaned.contains('\u0000')) error("tar 条目包含空字节")
        if (cleaned.startsWith("/") || Regex("^[a-zA-Z]:").containsMatchIn(cleaned)) {
            error("拒绝绝对路径 tar 条目：$raw")
        }
        val parts = cleaned.split('/').filter { it.isNotEmpty() && it != "." }
        for (part in parts) {
            if (part == "..") error("拒绝路径遍历 tar 条目：$raw")
        }
        return parts.joinToString("/")
    }

    private fun assertInsideRoot(root: File, candidate: File, rawName: String) {
        val rootPath: Path = root.toPath().normalize()
        val candPath: Path = candidate.toPath().normalize()
        if (!candPath.startsWith(rootPath)) {
            error("解包路径逃逸出目标目录：$rawName")
        }
    }

    private fun parseCString(buf: ByteArray, offset: Int, len: Int): String {
        var end = offset
        val limit = offset + len
        while (end < limit && buf[end].toInt() != 0) end++
        return String(buf, offset, end - offset, StandardCharsets.UTF_8).trim()
    }

    private fun parseOctal(buf: ByteArray, offset: Int, len: Int): Long {
        val text = parseCString(buf, offset, len).trim()
        if (text.isEmpty()) return 0L
        return text.toLongOrNull(8) ?: 0L
    }

    private fun readFully(input: InputStream, target: ByteArray): Int {
        var total = 0
        while (total < target.size) {
            val n = input.read(target, total, target.size - total)
            if (n == -1) break
            total += n
        }
        return total
    }

    private fun readExactBytes(input: InputStream, len: Int): ByteArray {
        require(len in 0..(1024 * 1024)) { "tar 扩展名称长度非法：$len" }
        val buf = ByteArray(len)
        val read = readFully(input, buf)
        if (read != len) error("tar 扩展头部截断")
        return buf
    }

    private fun skipFully(input: InputStream, count: Long) {
        var remaining = count
        val buf = ByteArray(8192)
        while (remaining > 0L) {
            val n = input.read(buf, 0, minOf(remaining, buf.size.toLong()).toInt())
            if (n == -1) break
            remaining -= n
        }
    }

    private fun skipPadding(input: InputStream, size: Long) {
        val rem = size % 512L
        if (rem != 0L) skipFully(input, 512L - rem)
    }
}

/**
 * PRoot 运行环境真实探测器（绝不伪造可用状态）。
 */
object LocalProotEnvironmentProbe {
    fun probe(
        storageDir: File,
        nativeLibDir: File?,
        rootfsArchive: File,
        coreArchive: File,
        supportedAbis: List<String>,
        sdkInt: Int,
    ): LocalProotProbeReport {
        val candidates = buildList {
            if (nativeLibDir != null) add(File(nativeLibDir, "libproot.so"))
            add(File(storageDir, "bin/proot"))
        }
        val prootFile = candidates.firstOrNull { it.exists() && it.isFile }
        val prootExecutable = prootFile?.canExecute() == true
        val prootElfValid = prootFile != null && hasElfMagic(prootFile)

        val loaderCandidates = buildList {
            if (nativeLibDir != null) add(File(nativeLibDir, "libproot-loader.so"))
            add(File(storageDir, "bin/proot-loader"))
        }
        val loaderDetected = loaderCandidates.any { it.exists() && it.isFile }

        val rootfsDir = File(storageDir, "rootfs")
        val shellCandidates = listOf(File(rootfsDir, "bin/sh"), File(rootfsDir, "usr/bin/sh"))
        val shellFile = shellCandidates.firstOrNull { it.exists() || Files.isSymbolicLink(it.toPath()) }
        val rootfsExtracted = shellFile != null

        val coreDir = File(storageDir, "core")
        val coreExtracted = coreDir.exists() && coreDir.isDirectory && (coreDir.listFiles()?.isNotEmpty() == true)

        val wxNoteZh = if (sdkInt >= 29 && prootFile != null && nativeLibDir != null && !prootFile.canonicalPath.startsWith(nativeLibDir.canonicalPath)) {
            "检测到 proot 位于私有可写目录，Android 10+（targetSdk≥29）的 W^X/SELinux 策略会阻止直接 execve，需以 libproot.so 打包进 nativeLibraryDir。"
        } else if (sdkInt >= 29) {
            "Android 10+（W^X/SELinux）限制从应用可写目录直接执行二进制；proot 须随 APK nativeLibraryDir (libproot.so) 交付并在真机验证 SELinux。"
        } else {
            "当前系统 API $sdkInt 无 Android 10+ W^X 限制，仍需在真机核验 ptrace 与 SELinux。"
        }
        val wxNoteEn = if (sdkInt >= 29) {
            "Android 10+ W^X/SELinux blocks execve from app data dirs; proot must ship as libproot.so in nativeLibraryDir and be verified on device."
        } else {
            "API $sdkInt lacks Android 10+ W^X restriction; ptrace and SELinux still require on-device verification."
        }

        val (ready, reasonZh, reasonEn) = when {
            !rootfsArchive.exists() || !coreArchive.exists() -> Triple(
                false,
                "尚未完成系统包（rootfs）或核心组件下载与 SHA-256 校验。",
                "Rootfs or core artifact has not been downloaded and verified.",
            )
            prootFile == null -> Triple(
                false,
                "未检测到 proot 二进制（已检查 nativeLibraryDir/libproot.so 与 bin/proot）。当前 APK 未预置 proot，真机运行尚未验证。",
                "proot binary not found (checked nativeLibraryDir/libproot.so and bin/proot). Not bundled or verified yet.",
            )
            !prootElfValid -> Triple(
                false,
                "检测到 ${prootFile.name} 但不是有效 ELF 可执行文件。",
                "Found ${prootFile.name} but ELF header is invalid.",
            )
            !prootExecutable -> Triple(
                false,
                "检测到 ${prootFile.name} 但缺少可执行权限（+x）。",
                "Found ${prootFile.name} without execute permission.",
            )
            !rootfsExtracted -> Triple(
                false,
                "rootfs 归档已下载，但尚未解包出 /bin/sh（需提供合法 .tar.gz Linux rootfs 包）。",
                "Rootfs downloaded but /bin/sh is not extracted (provide a valid .tar.gz rootfs).",
            )
            else -> Triple(true, null, null)
        }

        return LocalProotProbeReport(
            prootBinaryPath = prootFile?.absolutePath,
            prootBinaryDetected = prootFile != null,
            prootExecutable = prootExecutable,
            prootElfValid = prootElfValid,
            prootLoaderDetected = loaderDetected,
            supportedAbis = supportedAbis,
            sdkInt = sdkInt,
            rootfsArchiveInstalled = rootfsArchive.exists(),
            rootfsExtracted = rootfsExtracted,
            rootfsShellPath = shellFile?.absolutePath,
            coreArchiveInstalled = coreArchive.exists(),
            coreExtracted = coreExtracted,
            wxExecRestrictionNoteZh = wxNoteZh,
            wxExecRestrictionNoteEn = wxNoteEn,
            readyToLaunch = ready,
            blockingReasonZh = reasonZh,
            blockingReasonEn = reasonEn,
        )
    }

    fun hasElfMagic(file: File): Boolean {
        if (!file.exists() || !file.isFile || file.length() < 4L) return false
        return runCatching {
            FileInputStream(file).use { input ->
                val magic = ByteArray(4)
                input.read(magic) == 4 &&
                    magic[0] == 0x7F.toByte() &&
                    magic[1] == 'E'.code.toByte() &&
                    magic[2] == 'L'.code.toByte() &&
                    magic[3] == 'F'.code.toByte()
            }
        }.getOrDefault(false)
    }
}
