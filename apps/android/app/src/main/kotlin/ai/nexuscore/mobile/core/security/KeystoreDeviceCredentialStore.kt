package ai.nexuscore.mobile.core.security

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * 凭据加解密抽象（生产环境绑定 Android Keystore AES-256-GCM；单测可注入测试密钥校验迁移与篡改拦截）。
 */
interface CredentialCipher {
    fun encrypt(plaintext: String): String
    fun decrypt(encoded: String): String
}

/**
 * 同步键值存储抽象（生产环境绑定 MODE_PRIVATE SharedPreferences，使用 commit() 确保迁移落盘后再清明文）。
 */
interface CredentialKvStore {
    fun get(key: String): String?
    fun getAll(): Map<String, String>
    fun putSync(key: String, value: String): Boolean
    fun removeSync(key: String): Boolean
    fun clearSync(): Boolean
    fun deleteBackingStore(): Boolean
}

/**
 * Android Keystore 硬件/系统保护的 AES-256-GCM 加解密器。
 * 密钥永不离开 Keystore，每次加密生成随机 12 字节 IV 并附带 128 位认证标签。
 */
class AndroidKeystoreCipher(
    private val keyAlias: String = DEFAULT_KEY_ALIAS,
) : CredentialCipher {
    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(keyAlias, null)
        if (existing is SecretKey) return existing

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            keyAlias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    override fun encrypt(plaintext: String): String {
        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))
        val encoder = Base64.getEncoder()
        return "${encoder.encodeToString(iv)}:${encoder.encodeToString(ciphertext)}"
    }

    override fun decrypt(encoded: String): String {
        val sep = encoded.indexOf(':')
        require(sep > 0 && sep < encoded.lastIndex) { "凭据密文格式损坏" }
        val decoder = Base64.getDecoder()
        val iv = decoder.decode(encoded.substring(0, sep))
        val ciphertext = decoder.decode(encoded.substring(sep + 1))
        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
        val plain = cipher.doFinal(ciphertext)
        return String(plain, StandardCharsets.UTF_8)
    }

    companion object {
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val DEFAULT_KEY_ALIAS = "nexuscore_device_credentials_aes_v1"
        private const val AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_BITS = 128
    }
}

/**
 * 基于私有 SharedPreferences 的同步存储（仅保存密文，禁止开启 allowBackup）。
 */
class SharedPrefsCredentialKvStore(
    private val context: Context,
    private val prefsName: String,
) : CredentialKvStore {
    private val prefs get() = context.getSharedPreferences(prefsName, Context.MODE_PRIVATE)

    override fun get(key: String): String? = prefs.getString(key, null)

    override fun getAll(): Map<String, String> = prefs.all
        .mapNotNull { (k, v) -> (v as? String)?.let { k to it } }
        .toMap()

    override fun putSync(key: String, value: String): Boolean =
        prefs.edit().putString(key, value).commit()

    override fun removeSync(key: String): Boolean =
        prefs.edit().remove(key).commit()

    override fun clearSync(): Boolean =
        prefs.edit().clear().commit()

    override fun deleteBackingStore(): Boolean {
        val cleared = clearSync()
        val deleted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            runCatching { context.deleteSharedPreferences(prefsName) }.getOrDefault(false)
        } else {
            cleared
        }
        return cleared || deleted
    }
}

/**
 * Android Keystore 加密的设备凭据存储。
 *
 * 安全保证：
 * - 启动时自动检测旧明文存储（[LEGACY_PREFS_NAME]），逐条加密落盘并回读校验通过后再删除明文条目与旧文件；
 * - 任何加密或落盘失败均 fail-closed：绝不回退写明文，也不丢失尚未迁移成功的旧条目；
 * - 永不在异常消息、日志或状态报告中输出令牌值。
 */
class KeystoreDeviceCredentialStore(
    private val encryptedStore: CredentialKvStore,
    private val legacyPlaintextStore: CredentialKvStore?,
    private val cipher: CredentialCipher,
    private val backedByKeystore: Boolean = true,
) : DeviceCredentialStore {
    @Volatile
    private var lastMigrationReport: CredentialMigrationReport = CredentialMigrationReport(
        backedByKeystore = backedByKeystore,
    )

    init {
        migrateLegacyIfNeeded()
    }

    /** 迁移旧版明文存储至 Keystore 加密存储，并彻底清除旧明文。 */
    @Synchronized
    fun migrateLegacyIfNeeded(): CredentialMigrationReport {
        val legacy = legacyPlaintextStore
            ?: return lastMigrationReport
        val legacyEntries = legacy.getAll()
        if (legacyEntries.isEmpty()) {
            val cleared = legacy.deleteBackingStore()
            lastMigrationReport = CredentialMigrationReport(
                migratedCount = 0,
                failedCount = 0,
                legacyCleared = cleared,
                backedByKeystore = backedByKeystore,
            )
            return lastMigrationReport
        }

        var migrated = 0
        var failed = 0
        var lastError: String? = null

        for ((rawKey, plainToken) in legacyEntries) {
            val key = normalizeKey(rawKey)
            if (key.isEmpty() || plainToken.isBlank()) {
                legacy.removeSync(rawKey)
                continue
            }
            val result = runCatching {
                val encoded = cipher.encrypt(plainToken)
                check(encryptedStore.putSync(key, encoded)) { "加密凭据写入失败 / Encrypted store commit failed" }
                val readback = encryptedStore.get(key)
                    ?: error("加密凭据回读为空 / Encrypted readback missing")
                check(cipher.decrypt(readback) == plainToken) { "加密凭据校验不一致 / Encrypted verification mismatch" }
                check(legacy.removeSync(rawKey)) { "旧明文条目删除失败 / Legacy plaintext delete failed" }
            }
            if (result.isSuccess) {
                migrated++
            } else {
                failed++
                lastError = result.exceptionOrNull()?.message ?: "凭据迁移失败 / Credential migration failed"
            }
        }

        val legacyCleared = if (failed == 0 && legacy.getAll().isEmpty()) {
            legacy.clearSync() && legacy.deleteBackingStore()
        } else {
            false
        }

        lastMigrationReport = CredentialMigrationReport(
            migratedCount = migrated,
            failedCount = failed,
            legacyCleared = legacyCleared,
            backedByKeystore = backedByKeystore,
            errorMessage = lastError,
        )
        return lastMigrationReport
    }

    override fun getToken(peerNodeId: String): String? {
        val key = normalizeKey(peerNodeId)
        if (key.isEmpty()) return null
        val encoded = encryptedStore.get(key) ?: return null
        return runCatching { cipher.decrypt(encoded) }.getOrNull()
    }

    override fun saveToken(peerNodeId: String, token: String) {
        val key = normalizeKey(peerNodeId)
        require(key.isNotEmpty()) { "peerNodeId 不能为空 / peerNodeId must not be blank" }
        require(token.isNotBlank()) { "设备凭据不能为空 / Device token must not be blank" }
        val encoded = cipher.encrypt(token)
        check(encryptedStore.putSync(key, encoded)) { "保存加密设备凭据失败 / Failed to persist encrypted credential" }
        // 若旧明文存储仍存在同键，保存新加密凭据后同步清除明文副本。
        legacyPlaintextStore?.removeSync(peerNodeId)
        legacyPlaintextStore?.removeSync(key)
    }

    override fun removeToken(peerNodeId: String) {
        val key = normalizeKey(peerNodeId)
        if (key.isEmpty()) return
        encryptedStore.removeSync(key)
        legacyPlaintextStore?.removeSync(peerNodeId)
        legacyPlaintextStore?.removeSync(key)
    }

    override fun clearAll() {
        encryptedStore.clearSync()
        legacyPlaintextStore?.clearSync()
        legacyPlaintextStore?.deleteBackingStore()
    }

    override fun listPeerNodeIds(): Set<String> =
        encryptedStore.getAll().keys
            .map { it.removePrefix(KEY_PREFIX) }
            .filter { it.isNotEmpty() }
            .toSet()

    override fun migrationReport(): CredentialMigrationReport = lastMigrationReport

    private fun normalizeKey(peerNodeId: String): String {
        val trimmed = peerNodeId.trim().removePrefix(KEY_PREFIX)
        return if (trimmed.isEmpty()) "" else "$KEY_PREFIX$trimmed"
    }

    companion object {
        const val ENCRYPTED_PREFS_NAME = "nexuscore_credentials_enc"
        const val LEGACY_PREFS_NAME = "nexuscore_credentials_legacy"
        private const val KEY_PREFIX = "tok_"

        fun create(context: Context): KeystoreDeviceCredentialStore {
            val appCtx = context.applicationContext
            return KeystoreDeviceCredentialStore(
                encryptedStore = SharedPrefsCredentialKvStore(appCtx, ENCRYPTED_PREFS_NAME),
                legacyPlaintextStore = SharedPrefsCredentialKvStore(appCtx, LEGACY_PREFS_NAME),
                cipher = AndroidKeystoreCipher(),
                backedByKeystore = true,
            )
        }
    }
}
