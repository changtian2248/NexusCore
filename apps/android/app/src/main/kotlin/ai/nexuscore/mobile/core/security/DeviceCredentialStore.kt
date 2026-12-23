package ai.nexuscore.mobile.core.security

/** 迁移结果摘要（绝不包含任何明文或密文令牌值）。 */
data class CredentialMigrationReport(
    val migratedCount: Int = 0,
    val failedCount: Int = 0,
    val legacyCleared: Boolean = true,
    val backedByKeystore: Boolean = false,
    val errorMessage: String? = null,
)

/**
 * 设备凭据（nxd_）存储接口。
 * 正式实现由 [KeystoreDeviceCredentialStore] 使用 Android Keystore（AES-256-GCM）加密持久化，
 * 绝不将明文令牌写入日志、备份或外部存储。
 */
interface DeviceCredentialStore {
    fun getToken(peerNodeId: String): String?
    fun saveToken(peerNodeId: String, token: String)
    fun removeToken(peerNodeId: String)
    fun clearAll()
    fun listPeerNodeIds(): Set<String> = emptySet()
    fun migrationReport(): CredentialMigrationReport = CredentialMigrationReport()
}

class InMemoryDeviceCredentialStore : DeviceCredentialStore {
    private val tokens = mutableMapOf<String, String>()

    override fun getToken(peerNodeId: String): String? = tokens[peerNodeId]

    override fun saveToken(peerNodeId: String, token: String) {
        tokens[peerNodeId] = token
    }

    override fun removeToken(peerNodeId: String) {
        tokens.remove(peerNodeId)
    }

    override fun clearAll() {
        tokens.clear()
    }

    override fun listPeerNodeIds(): Set<String> = tokens.keys.toSet()
}
